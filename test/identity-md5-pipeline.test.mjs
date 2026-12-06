import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { deriveEmailHashes, sourceResultId } from '../src/identity-enrich-core.mjs';
import { main } from '../src/identity-enrich.mjs';

const email = 'pipeline-lookup@example.com';
const hashes = deriveEmailHashes(email);
const otherEmail = 'contradictory-bridge@example.com';
const otherSha = deriveEmailHashes(otherEmail).sha256_lc_hem;
const input = { source_pixel_id: '5d81440d-520a-48e0-966f-ffa240bcb832', pppid: 'stable-page',
  input_hash_type: 'md5', input_hash: hashes.md5_lc_hem, observed_at: '2026-12-05 21:00:00.000',
  custom_params: '{"campaign":"preserve"}' };
const expectedId = sourceResultId({ source: 'rktad', sourcePixelId: input.source_pixel_id,
  pppid: input.pppid, inputHashType: input.input_hash_type, inputHash: input.input_hash });
const primary = { source_name: 'fixture_primary', source_role: 'primary', priority: 1, enabled: 1,
  database_name: 'fixture', table_name: 'profiles', hash_type: 'sha256', hash_encoding: 'lower_hex',
  hash_column: 'hem', email_column: 'email', hash_key_column: 'hem_hash', hash_key_function: 'cityHash64' };
const shaFallback = { ...primary, source_name: 'fixture_sha', source_role: 'fallback', priority: 30,
  table_name: 'sha_emails', hash_column: 'sha256_lc_hem', hash_key_column: null, hash_key_function: null };
const md5Fallback = { ...shaFallback, source_name: 'fixture_md5', priority: 31,
  table_name: 'md5_emails', hash_type: 'md5', hash_encoding: 'binary', hash_column: 'md5_bin' };

async function runFixture(mode) {
  const inserted = [], queries = [];
  const server = http.createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const url = new URL(req.url, 'http://fixture');
      const sql = url.searchParams.get('query') || body;
      queries.push(sql);
      assert.equal(url.searchParams.has('password'), false);
      assert.equal(req.headers['x-clickhouse-key'], 'fixture-only');
      let rows = [];
      if (url.pathname === '/source') {
        if (sql.includes('AS source_pixel_id')) rows = [input];
      } else if (sql.startsWith('INSERT INTO pixel.identity_results_v1')) {
        assert.match(sql, /async_insert\s*=\s*0/);
        inserted.push(...body.trim().split('\n').map(JSON.parse));
      } else if (sql.includes('FROM pixel.identity_hem_email_sources_v1')) rows = [primary, shaFallback, md5Fallback];
      else if (sql.includes('FROM system.columns')) rows = ['hem', 'email', 'hem_hash', 'sha256_lc_hem', 'md5_bin'].map(name => ({ name }));
      else if (sql.includes('FROM system.tables')) rows = [{ sorting_key: sql.includes("'md5_emails'") ? 'md5_bin' : 'sha256_lc_hem' }];
      else if (sql.includes('canonical_sha256s') && sql.includes('NETNEW.md5_to_sha256')) {
        assert.match(sql, /UNION ALL SELECT md5_bin, sha_bin FROM pixel\.extra_md5_bridge/);
        assert.match(sql, /md5_bin IN \(unhex\('/);
        rows = [{ input_hash: input.input_hash, canonical_sha256s: mode === 'ambiguous_bridge'
          ? [hashes.sha256_lc_hem, otherSha] : [mode === 'fallback_conflict' ? otherSha : hashes.sha256_lc_hem] }];
      } else if (sql.includes('FROM fixture.profiles') && mode === 'profile') {
        rows = [{ hem: hashes.sha256_lc_hem, email, first_name: 'Fixture', profile_pid_all: 'b'.repeat(32) }];
      } else if (sql.includes('FROM fixture.sha_emails')) {
        rows = [{ matched_hash: mode === 'fallback_conflict' ? otherSha : hashes.sha256_lc_hem,
          email: mode === 'fallback_conflict' ? otherEmail : email }];
      } else if (sql.includes('FROM fixture.md5_emails')) rows = [{ matched_hash: input.input_hash, email }];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(rows.map(row => JSON.stringify(row) + '\n').join(''));
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const stats = await main(['--start', '2026-12-05T20:00:00Z', '--end', '2026-12-05T22:00:00Z'], {
      IDENTITY_SOURCE_CH_URL: origin + '/source', IDENTITY_SOURCE_CH_PASSWORD: 'fixture-only',
      IDENTITY_HOST_CH_URL: origin + '/host', IDENTITY_HOST_CH_USER: 'fixture', IDENTITY_HOST_CH_PASSWORD: 'fixture-only',
      IDENTITY_EXTRA_MD5_BRIDGE_TABLE: 'pixel.extra_md5_bridge', IDENTITY_CHANGE_FEED_ENABLED: '0',
    });
    assert.equal(inserted.length, 1);
    const row = inserted[0];
    assert.equal(row.source_result_id, expectedId);
    assert.equal(row.input_hash, input.input_hash);
    assert.equal(row.pppid, input.pppid);
    assert.deepEqual(row.custom_params, { campaign: 'preserve' });
    return { row, stats, queries };
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('full resolver uses added MD5 bridge and verified fallback for email-only recovery', async () => {
  const { row, stats } = await runFixture('email_only');
  assert.equal(stats.success, 1);
  assert.equal(row.status, 'success');
  assert.equal(row.canonical_sha256, hashes.sha256_lc_hem);
  assert.equal(row.payload.email, email);
  assert.equal(row.profile_pid_all, null);
});

test('full resolver reaches rich primary profiles through the added MD5 bridge', async () => {
  const { row, stats, queries } = await runFixture('profile');
  assert.equal(stats.success, 1);
  assert.equal(row.status, 'success');
  assert.equal(row.profile_pid_all, 'b'.repeat(32));
  assert.equal(row.payload.first_name, 'Fixture');
  assert.equal(queries.some(sql => sql.includes('FROM fixture.md5_emails') || sql.includes('FROM fixture.sha_emails')), false);
});

test('full resolver retains ambiguous bridge errors despite a valid direct MD5 fallback', async () => {
  const { row, stats } = await runFixture('ambiguous_bridge');
  assert.equal(stats.errors, 1);
  assert.equal(stats.success, 0);
  assert.equal(row.status, 'error');
  assert.equal(row.error_code, 'ambiguous_md5_bridge');
  assert.equal(row.profile_pid_all, null);
  assert.equal(row.payload.resolved, false);
  assert.equal(row.payload.email, undefined);
});

test('full resolver publishes fallback disagreement as an error without inferred identity', async () => {
  const { row, stats } = await runFixture('fallback_conflict');
  assert.equal(stats.errors, 1);
  assert.equal(stats.success, 0);
  assert.equal(row.status, 'error');
  assert.equal(row.error_code, 'ambiguous_fallback_hash');
  assert.match(row.error_message, /disagree/);
  assert.equal(row.profile_pid_all, null);
  assert.equal(row.payload.resolved, false);
  assert.equal(row.payload.email, undefined);
});
