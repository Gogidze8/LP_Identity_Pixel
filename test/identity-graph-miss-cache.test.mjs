import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { graphLookupHashes, readConfig, resolveWindow } from '../src/identity-enrich.mjs';
import { deriveEmailHashes, sourceResultId } from '../src/identity-enrich-core.mjs';

const revision = 'a'.repeat(64), target = 'pixel.recovery', cache = 'pixel.graph_misses';
const options = { start: '2026-12-05T00:00:00Z', end: '2026-12-06T00:00:00Z', limit: 10000, backfill: true, backfillSource: 'results', backfillHashTable: target, refreshUnmatched: true };
const config = { ...readConfig({ IDENTITY_BACKFILL_GRAPH_MISS_TABLE: cache,
  IDENTITY_BACKFILL_REQUEST_HASH_TABLE: target }), referenceRevision: revision };
const h1 = '1'.repeat(64), h2 = '2'.repeat(64);

test('graph cache requires validated names and the exact recovery scope; refresh always bypasses it', async () => {
  for (const key of ['IDENTITY_BACKFILL_GRAPH_MISS_TABLE', 'IDENTITY_BACKFILL_REQUEST_HASH_TABLE']) {
    assert.throws(() => readConfig({ [key]: 'pixel.bad; SELECT 1' }), /invalid/);
  }
  const bypass = async () => assert.fail('cache must not be queried');
  for (const changed of [{ backfill: false }, { backfillSource: 'observations' },
    { backfillHashTable: 'pixel.other' }, { backfillHashTable: '' }, { refresh: true }]) {
    assert.deepEqual(await graphLookupHashes([h1], { ...options, ...changed }, config, bypass), [h1]);
  }
  for (const changed of [{ backfillGraphMissTable: '' }, { backfillRequestHashTable: '' },
    { referenceRevision: '' }, { referenceRevision: 'invalid' }]) {
    assert.deepEqual(await graphLookupHashes([h1], options, { ...config, ...changed }, bypass), [h1]);
  }
});

test('only exact proven-negative candidates under the current revision avoid graph lookup', async () => {
  const input = [h1, h2];
  const remaining = await graphLookupHashes(input, options, config, async sql => {
    assert.match(sql, /FROM pixel\.graph_misses/);
    assert.ok(sql.includes(`reference_revision = '${revision}'`));
    assert.ok(sql.includes(`unhex('${h1}')`));
    return [{ sha256: h1, reference_revision: revision },
      { sha256: h2, reference_revision: 'b'.repeat(64) },
      { sha256: '3'.repeat(64), reference_revision: revision }];
  });
  assert.deepEqual(remaining, [h2]);
  assert.deepEqual(input, [h1, h2], 'canonical input must not be mutated');
  assert.deepEqual(await graphLookupHashes(input, options, config, async () => []), input);
  await assert.rejects(graphLookupHashes(input, options, config, async () => { throw Error('cache unavailable'); }), /unavailable/);
  await assert.rejects(graphLookupHashes(input, options, config, async () => [{ sha256: h1 }]), /Invalid graph-miss/);
});

const email = 'negative-cache@example.com', hashes = deriveEmailHashes(email);
const input = { source_pixel_id: '5d81440d-520a-48e0-966f-ffa240bcb832', pppid: 'stable-page',
  input_hash_type: 'md5', input_hash: hashes.md5_lc_hem, observed_at: '2026-12-05 21:00:00.000',
  custom_params: '{"campaign":"preserve"}' };
const id = sourceResultId({ source: 'rktad', sourcePixelId: input.source_pixel_id,
  pppid: input.pppid, inputHashType: 'md5', inputHash: input.input_hash });
const registry = [
  { source_name: 'primary', source_role: 'primary', database_name: 'fixture', table_name: 'profiles', hash_column: 'hem', hash_key_column: 'hem_hash' },
  { source_name: 'flat', source_role: 'supplement', database_name: 'fixture', table_name: 'flat', hash_column: 'sha256_lc_hem' },
  { source_name: 'fallback', source_role: 'fallback', database_name: 'fixture', table_name: 'emails', hash_column: 'sha256_lc_hem', hash_type: 'sha256', hash_encoding: 'lower_hex', email_column: 'email' },
];
async function pipeline(mode) {
  const inserted = [], queries = [];
  const server = http.createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const sql = new URL(req.url, 'http://fixture').searchParams.get('query') || body;
      queries.push(sql); let rows = [];
      if (sql.startsWith('INSERT INTO')) inserted.push(...body.trim().split('\n').map(JSON.parse));
      else if (sql.includes('FROM pixel.graph_misses')) {
        if (mode === 'cache_failure') throw Error('proof table unavailable');
        rows = mode === 'unknown' ? [] : [{ sha256: hashes.sha256_lc_hem, reference_revision: mode === 'mismatch' ? 'b'.repeat(64) : revision }];
      } else if (sql.includes('canonical_sha256s')) rows = [{ input_hash: input.input_hash,
        canonical_sha256s: mode === 'ambiguous' ? [hashes.sha256_lc_hem, h2] : [hashes.sha256_lc_hem] }];
      else if (sql.includes('FROM fixture.profiles')) rows = [{ hem: hashes.sha256_lc_hem, email, profile_pid_all: 'c'.repeat(32) }];
      else if (sql.includes('FROM fixture.emails')) rows = [{ matched_hash: hashes.sha256_lc_hem, email }];
      else if (sql.includes('FROM pixel.identity_results_v1') && mode === 'existing_profile') rows = [{ source_result_id: id, status: 'success', profile_pid_all: 'c'.repeat(32) }];
      res.writeHead(200); res.end(rows.map(row => JSON.stringify(row) + '\n').join(''));
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    async function* rows() { yield input; }
    const run = () => resolveWindow({ ...options, refresh: mode === 'refresh' },
      { ...config, sourceUrl: `http://127.0.0.1:${server.address().port}`, hostHttpUrl: `http://127.0.0.1:${server.address().port}`, hostPassword: 'test-only' }, registry, { rows });
    if (mode === 'cache_failure') { await assert.rejects(run(), /proof table unavailable/); assert.equal(inserted.length, 0); }
    else {
      const stats = await run();
      if (mode === 'existing_profile') { assert.equal(stats.skipped, 1); assert.equal(inserted.length, 0); }
      else {
        assert.equal(inserted.length, 1); const row = inserted[0];
        assert.equal(row.source_result_id, id); assert.equal(row.input_hash, input.input_hash);
        assert.equal(row.pppid, input.pppid); assert.deepEqual(row.custom_params, { campaign: 'preserve' });
        if (mode === 'ambiguous') { assert.equal(row.status, 'error'); assert.equal(row.error_code, 'ambiguous_md5_bridge'); }
        else { assert.equal(row.status, 'success'); assert.equal(row.canonical_sha256, hashes.sha256_lc_hem); assert.equal(row.payload.email, email); }
        assert.equal(row.profile_pid_all, ['unknown', 'mismatch', 'refresh'].includes(mode) ? 'c'.repeat(32) : null);
      }
    }
    return queries;
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

for (const mode of ['proven_negative', 'unknown', 'mismatch', 'refresh', 'existing_profile', 'ambiguous', 'cache_failure']) {
  test(`targeted pipeline preserves fallback/profile/error behavior: ${mode}`, async () => {
    const queries = await pipeline(mode);
    const graphQueries = queries.filter(sql => /FROM fixture\.(profiles|flat)/.test(sql));
    assert.equal(graphQueries.length, ['unknown', 'mismatch', 'refresh'].includes(mode) ? 2 : 0);
    if (mode === 'proven_negative') assert.ok(queries.some(sql => sql.includes('FROM fixture.emails')), 'verified fallback still runs');
    if (['refresh', 'existing_profile', 'ambiguous'].includes(mode)) assert.equal(queries.some(sql => sql.includes('FROM pixel.graph_misses')), false);
  });
}
