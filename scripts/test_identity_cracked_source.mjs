// Read-only production-source checks. No result inserts or historical processing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lookupFallback, resultRow } from '../src/identity-enrich.mjs';
import { deriveEmailHashes, sourceResultId } from '../src/identity-enrich-core.mjs';

const source = {
  source_name: 'crack_cracked_final_sha256', source_role: 'fallback',
  database_name: 'crack', table_name: 'cracked_final', hash_type: 'sha256',
  hash_encoding: 'lower_hex', hash_column: 'sha256_lc_hem', email_column: 'email',
};
function query(sql, format = 'JSONEachRow') {
  assert.match(sql.trim(), /^(SELECT|EXPLAIN)\b/);
  const output = execFileSync('clickhouse-client', ['--readonly', '1', '--max_threads', '2',
    '--max_memory_usage', '1073741824', '--max_execution_time', '30',
    '--query', `${sql} FORMAT ${format}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return format === 'JSONEachRow' ? output.trim().split('\n').filter(Boolean).map(JSON.parse) : output;
}
const metadata = query("SELECT sorting_key,total_rows FROM system.tables WHERE database='crack' AND name='cracked_final'")[0];
assert.equal(metadata.sorting_key, 'sha256_lc_hem');
const samples = query('SELECT sha256_lc_hem,md5_lc_hem,email,hash_verified FROM crack.cracked_final LIMIT 100');
assert.equal(samples.length, 100);
const canonicalById = new Map();
const candidates = [];
for (const sample of samples) {
  assert.equal(sample.hash_verified, 1);
  const hashes = deriveEmailHashes(sample.email);
  assert.equal(hashes.sha256_lc_hem, sample.sha256_lc_hem);
  assert.equal(hashes.md5_lc_hem, sample.md5_lc_hem);
  for (const type of ['sha256', 'md5']) {
    const candidate = { source: 'rktad', sourcePixelId: '5d81440d-520a-48e0-966f-ffa240bcb832',
      pppid: 'read-only-cracked-source-test', inputHashType: type,
      inputHash: hashes[`${type}_lc_hem`], observedAt: '2026-09-16 00:00:00.000', customParams: {} };
    candidate.sourceResultId = sourceResultId(candidate);
    canonicalById.set(candidate.sourceResultId, sample.sha256_lc_hem);
    candidates.push(candidate);
  }
}
let lookupSql;
const matches = await lookupFallback(candidates, [source], {}, canonicalById, async sql => {
  lookupSql = sql;
  return query(sql);
});
for (const candidate of candidates) {
  const match = matches.get(candidate.inputHash);
  assert.ok(match);
  const row = resultRow(candidate, canonicalById.get(candidate.sourceResultId), null, null, null, match);
  assert.equal(row.status, 'success');
  assert.equal(row.source_result_id, candidate.sourceResultId);
  assert.equal(row.profile_pid_all, null);
  assert.equal(row.field_sources.email, source.source_name);
}
const plan = query(`EXPLAIN indexes=1 ${lookupSql}`, 'TSVRaw');
assert.match(plan, /PrimaryKey/);
const granules = [...plan.matchAll(/Granules: (\d+)\/(\d+)/g)].map(m => [Number(m[1]), Number(m[2])]);
assert.ok(granules.some(([selected,total]) => selected < total / 10), 'Expected bounded indexed lookup');
console.log(JSON.stringify({ source: source.source_name, source_rows: metadata.total_rows,
  verified_sample_emails: samples.length, tested_candidates: candidates.length,
  successful_in_memory_results: candidates.length, primary_key_pruning: true,
  result_rows_written: 0 }));
