import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveEmailHashes, sourceResultId } from '../src/identity-enrich-core.mjs';
import { lookupFallback, resultRow, shouldSkip } from '../src/identity-enrich.mjs';

const email = 'lookup-fixture@example.com';
const hashes = deriveEmailHashes(email);
const md5Source = {
  source_name: 'verified_md5_lookup', source_role: 'fallback',
  database_name: 'pixel', table_name: 'verified_md5_lookup', hash_type: 'md5',
  hash_encoding: 'binary', hash_column: 'md5_bin', email_column: 'email',
};
const shaSource = {
  ...md5Source, source_name: 'verified_sha256_lookup', table_name: 'verified_sha256_lookup',
  hash_type: 'sha256', hash_encoding: 'lower_hex', hash_column: 'sha256_lc_hem',
};
function candidate(type, value = hashes[`${type}_lc_hem`], page = 'page-md5-expansion') {
  const result = {
    source: 'rktad', sourcePixelId: '5d81440d-520a-48e0-966f-ffa240bcb832',
    pppid: page, inputHashType: type, inputHash: value,
    observedAt: '2026-12-05 21:00:00.000', customParams: { campaign: 'unchanged' },
  };
  return { ...result, sourceResultId: sourceResultId(result) };
}

test('new indexed MD5 fallback resolves without a bridge and preserves immutable association', async () => {
  const c = candidate('md5');
  const before = structuredClone(c);
  const matches = await lookupFallback([c], [shaSource, md5Source], {}, new Map(), async sql => {
    assert.match(sql, /FROM pixel\.verified_md5_lookup/);
    assert.match(sql, new RegExp(`WHERE md5_bin IN \\(unhex\\('${c.inputHash}'\\)\\)`));
    assert.doesNotMatch(sql, /WHERE lower\(/);
    return [{ matched_hash: c.inputHash, email: ` ${email.toUpperCase()} ` }];
  });
  const row = resultRow(c, null, null, null, null, matches.get(c.inputHash));
  assert.equal(row.status, 'success');
  assert.equal(row.canonical_sha256, hashes.sha256_lc_hem);
  assert.equal(row.payload.email, email);
  assert.equal(row.profile_pid_all, null, 'email-only lookup must not fabricate a person ID');
  assert.equal(row.source_result_id, before.sourceResultId);
  assert.equal(row.input_hash, before.inputHash);
  assert.equal(row.pppid, before.pppid);
  assert.deepEqual(row.custom_params, before.customParams);
  assert.equal(row.field_sources.email, md5Source.source_name);
  assert.deepEqual(c, before, 'lookup and resolution must not mutate captured associations');
});

test('mixed MD5 and SHA candidates only query their compatible indexed sources', async () => {
  const md5 = candidate('md5'), sha = candidate('sha256');
  const queries = [];
  const matches = await lookupFallback([md5, sha], [shaSource, md5Source], {}, new Map(), async sql => {
    queries.push(sql);
    if (sql.includes('FROM pixel.verified_md5_lookup')) {
      assert.ok(sql.includes(md5.inputHash));
      assert.ok(!sql.includes(sha.inputHash));
      return [{ matched_hash: md5.inputHash, email }];
    }
    assert.ok(sql.includes(sha.inputHash));
    assert.ok(!sql.includes(md5.inputHash));
    return [{ matched_hash: sha.inputHash, email }];
  });
  assert.equal(queries.length, 2);
  assert.equal(matches.size, 2);
  for (const c of [md5, sha]) assert.equal(matches.get(c.inputHash).email, email);
});

test('invalid direct MD5 rows do not turn an unresolved input into a match', async () => {
  const c = candidate('md5');
  const matches = await lookupFallback([c], [md5Source], {}, new Map(), async () => [
    { matched_hash: c.inputHash, email: 'different@example.com' },
    { matched_hash: c.inputHash, email: '' },
    { matched_hash: c.inputHash, email: 'not-an-email' },
  ]);
  assert.equal(matches.has(c.inputHash), false);
  const row = resultRow(c, null, null, null, null, matches.get(c.inputHash));
  assert.equal(row.status, 'not_found');
  assert.equal(row.payload.resolved, false);
});

test('normalized duplicate emails within and across sources remain one priority-preserving match', async () => {
  const c = candidate('md5');
  const matches = await lookupFallback([c], [shaSource, md5Source], {},
    new Map([[c.sourceResultId, hashes.sha256_lc_hem]]), async sql => {
      const hash = sql.includes('verified_md5_lookup') ? c.inputHash : hashes.sha256_lc_hem;
      return [{ matched_hash: hash, email }, { matched_hash: hash, email: ` ${email.toUpperCase()} ` }];
    });
  assert.deepEqual(matches.get(c.inputHash), { email, source: shaSource.source_name });
});

test('conflicting verified bridged-SHA and direct-MD5 emails fail closed in either source order', async () => {
  const c = candidate('md5');
  const otherEmail = 'bridge-mismatch@example.com';
  const otherSha = deriveEmailHashes(otherEmail).sha256_lc_hem;
  for (const sources of [[shaSource, md5Source], [md5Source, shaSource]]) {
    const matches = await lookupFallback([c], sources, {},
      new Map([[c.sourceResultId, otherSha]]), async sql => sql.includes('verified_md5_lookup')
        ? [{ matched_hash: c.inputHash, email }]
        : [{ matched_hash: otherSha, email: otherEmail }]);
    assert.deepEqual(matches.get(c.inputHash), { error: 'ambiguous_fallback_hash' });
  }
});

test('a later agreeing source cannot clear a previously detected fallback conflict', async () => {
  const c = candidate('md5');
  const otherEmail = 'bridge-mismatch@example.com';
  const otherSha = deriveEmailHashes(otherEmail).sha256_lc_hem;
  const matches = await lookupFallback([c], [shaSource, md5Source, { ...md5Source, source_name: 'later_md5' }], {},
    new Map([[c.sourceResultId, otherSha]]), async sql => sql.includes('verified_md5_lookup')
      ? [{ matched_hash: c.inputHash, email }]
      : [{ matched_hash: otherSha, email: otherEmail }]);
  assert.deepEqual(matches.get(c.inputHash), { error: 'ambiguous_fallback_hash' });
});

test('direct MD5 recovery cannot override an ambiguous bridge or contradictory canonical SHA', async () => {
  const c = candidate('md5');
  const matches = await lookupFallback([c], [md5Source], {}, new Map(),
    async () => [{ matched_hash: c.inputHash, email }]);
  const fallback = matches.get(c.inputHash);
  const ambiguous = resultRow(c, null, null, null, null, fallback, undefined, undefined, 'ambiguous_md5_bridge');
  assert.equal(ambiguous.status, 'error');
  assert.equal(ambiguous.payload.resolved, false);
  assert.equal(ambiguous.payload.email, undefined);
  const wrongSha = deriveEmailHashes('wrong-canonical@example.com').sha256_lc_hem;
  const mismatch = resultRow(c, wrongSha, null, null, null, fallback);
  assert.equal(mismatch.status, 'error');
  assert.equal(mismatch.error_code, 'hash_email_mismatch');
  assert.equal(mismatch.payload.email, undefined);
});

test('reference revision retries misses, while richer-profile rechecks require explicit refresh for successes', () => {
  const oldRevision = 'a'.repeat(64), newRevision = 'b'.repeat(64);
  const config = { changeFeedEnabled: true, referenceRevision: newRevision };
  assert.equal(shouldSkip({ status: 'not_found', reference_revision: oldRevision }, {}, config), false);
  assert.equal(shouldSkip({ status: 'not_found', reference_revision: newRevision }, {}, config), true);
  const emailOnly = { status: 'success', profile_pid_all: null, reference_revision: oldRevision };
  assert.equal(shouldSkip(emailOnly, {}, config), true);
  assert.equal(shouldSkip(emailOnly, { refresh: true }, config), false);
});
