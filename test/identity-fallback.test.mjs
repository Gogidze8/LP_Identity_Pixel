import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveEmailHashes, sourceResultId } from '../src/identity-enrich-core.mjs';
import { lookupFallback, resultRow } from '../src/identity-enrich.mjs';

const email = 'test@example.com';
const hashes = deriveEmailHashes(email);
const source = {
  source_name: 'crack_cracked_final_sha256', source_role: 'fallback',
  database_name: 'crack', table_name: 'cracked_final', hash_type: 'sha256',
  hash_encoding: 'lower_hex', hash_column: 'sha256_lc_hem', email_column: 'email',
};
function candidate(type) {
  const value = { source: 'rktad', sourcePixelId: '5d81440d-520a-48e0-966f-ffa240bcb832',
    pppid: 'page-test', inputHashType: type, inputHash: hashes[`${type}_lc_hem`],
    observedAt: '2026-09-16 12:00:00.000', customParams: {} };
  return { ...value, sourceResultId: sourceResultId(value) };
}

test('SHA fallback serves direct and bridged MD5 inputs through one indexed lookup', async () => {
  const sha = candidate('sha256'), md5 = candidate('md5');
  let calls = 0;
  const matches = await lookupFallback([sha, md5], [source], {},
    new Map([[md5.sourceResultId, hashes.sha256_lc_hem]]), async sql => {
      calls++;
      assert.match(sql, /WHERE sha256_lc_hem IN/);
      assert.ok(!sql.includes(md5.inputHash), 'MD5 must never scan the SHA-sorted source');
      return [{ matched_hash: hashes.sha256_lc_hem, email: ' Test@Example.COM ' }];
    });
  assert.equal(calls, 1);
  assert.equal(matches.size, 2);
  for (const c of [sha, md5]) {
    const row = resultRow(c, hashes.sha256_lc_hem, null, null, null, matches.get(c.inputHash));
    assert.equal(row.status, 'success');
    assert.equal(row.payload.email, email);
    assert.equal(row.field_sources.email, source.source_name);
    assert.equal(row.profile_pid_all, null);
    assert.equal(row.source_result_id, c.sourceResultId);
    assert.equal(row.pppid, c.pppid);
    assert.equal('first_name' in row.payload, false);
  }
});

test('MD5 without a canonical bridge does not query a SHA-only source', async () => {
  const matches = await lookupFallback([candidate('md5')], [source], {}, new Map(),
    async () => { assert.fail('unindexed lookup'); });
  assert.equal(matches.size, 0);
});

test('fallback rejects incorrect hash/email pairs and accepts a subsequent valid row', async () => {
  const c = candidate('sha256');
  for (const valid of [false, true]) {
    const rows = [{ matched_hash: c.inputHash, email: 'wrong@example.com' },
      { matched_hash: c.inputHash, email: 'invalid' }];
    if (valid) rows.push({ matched_hash: c.inputHash, email });
    const result = await lookupFallback([c], [source], {}, new Map(), async () => rows);
    assert.equal(result.has(c.inputHash), valid);
  }
});

test('source priority is preserved and fallback never overrides existing profile sources', async () => {
  const c = candidate('sha256');
  const matches = await lookupFallback([c], [source, { ...source, source_name: 'later' }], {},
    new Map(), async () => [{ matched_hash: c.inputHash, email }]);
  assert.equal(matches.get(c.inputHash).source, source.source_name);
  const row = resultRow(c, c.inputHash,
    { email, first_name: 'Existing', _source_name: 'primary' }, null, null, matches.get(c.inputHash));
  assert.equal(row.payload.first_name, 'Existing');
  assert.equal(row.field_sources.email, 'primary');
});

test('fallback cannot turn ambiguous or inconsistent canonical matches into success', () => {
  const c = candidate('md5');
  const fallback = { email, source: source.source_name };
  const ambiguous = resultRow(c, null, null, null, null, fallback, undefined, undefined, 'ambiguous_md5_bridge');
  assert.equal(ambiguous.status, 'error');
  assert.equal(ambiguous.payload.resolved, false);
  const mismatch = resultRow(c, 'a'.repeat(64), null, null, null, fallback);
  assert.equal(mismatch.status, 'error');
  assert.equal(mismatch.error_code, 'hash_email_mismatch');
});

test('existing binary MD5 fallback support still validates and resolves the email', async () => {
  const c = candidate('md5');
  const md5Source = { ...source, hash_type: 'md5', hash_encoding: 'binary', hash_column: 'md5_bin' };
  const matches = await lookupFallback([c], [md5Source], {}, new Map(), async sql => {
    assert.match(sql, /unhex\('/);
    return [{ matched_hash: c.inputHash, email }];
  });
  const row = resultRow(c, null, null, null, null, matches.get(c.inputHash));
  assert.equal(row.status, 'success');
  assert.equal(row.canonical_sha256, hashes.sha256_lc_hem);
});
