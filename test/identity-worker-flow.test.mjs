import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const hash = createHash('sha256').update('fixture@example.com').digest('hex');
async function fixture(fn) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'identity-worker-flow-'));
  const stateFile = path.join(directory, 'database.json'), host = path.join(directory, 'host');
  const checkpoint = path.join(directory, 'progress.json'), health = path.join(directory, 'health.json');
  await writeFile(stateFile, JSON.stringify({ rows: [], inserts: 0 }));
  const initialCheckpoint = { version: 1, completed_until: new Date(Date.now() - 30 * 60000).toISOString() };
  await writeFile(checkpoint, JSON.stringify(initialCheckpoint));
  const program = `#!${process.execPath}
import fs from 'node:fs';
const sql=process.argv[process.argv.indexOf('--query')+1], file=process.env.FIXTURE_DATABASE;
const state=JSON.parse(fs.readFileSync(file,'utf8'));let rows=[];
if(sql.includes('FROM pixel.identity_hem_email_sources_v1')) rows=[{source_name:'fixture_primary',source_role:'primary',priority:1,enabled:1,database_name:'fixture',table_name:'profiles',hash_type:'sha256',hash_encoding:'lower_hex',hash_column:'hem',email_column:'email',hash_key_column:'hem_hash',hash_key_function:'cityHash64'}];
else if(sql.includes('FROM system.columns')) rows=['hem','email','hem_hash'].map(name=>({name}));
else if(sql.includes('FROM pixel.identity_results_v1')) rows=state.rows.filter(row=>sql.includes("'"+row.source_result_id+"'"));
else if(sql.includes(' AS hem, cityHash64(')) rows=[...sql.matchAll(/SELECT '([0-9a-f]{64})' AS hem/g)].map(m=>({hem:m[1],hem_hash:'1'}));
else if(sql.includes('FROM fixture.profiles')&&sql.includes('${hash}')) rows=[{hem:'${hash}',email:'fixture@example.com',first_name:'Fixture',profile_pid_all:'${'b'.repeat(32)}'}];
else if(sql.startsWith('INSERT INTO')){
 const input=fs.readFileSync(0,'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse);state.inserts++;
 for(const row of input){const at=state.rows.findIndex(x=>x.source_result_id===row.source_result_id);if(at<0)state.rows.push(row);else state.rows[at]=row;}
 fs.writeFileSync(file,JSON.stringify(state));
 if(process.env.FIXTURE_ACK_FAIL==='1'){console.error('fixture acknowledgement lost after durable write');process.exit(1);}
}
for(const row of rows)console.log(JSON.stringify(row));
`;
  // Node resolves ESM by extension for this executable.
  const executable = host + '.mjs'; await writeFile(executable, program); await chmod(executable, 0o700);
  const observed = new Date(Date.now() - 15 * 60000).toISOString().replace('T', ' ').replace('Z', '');
  const candidates = [hash, 'f'.repeat(64)].map((input_hash, i) => ({ source_pixel_id: '5d81440d-520a-48e0-966f-ffa240bcb832', pppid: `fixture-page-${i}`,
    input_hash_type: 'sha256', input_hash, observed_at: observed, custom_params: '{}' }));
  let failStream = false;
  const server = http.createServer((req, res) => {
    let sql = ''; req.setEncoding('utf8');req.on('data', value => sql += value);req.on('end', () => {
      res.setHeader('Content-Type', 'application/x-ndjson');
      if (sql.includes('AS source_pixel_id')) {
        if (failStream) { res.end(JSON.stringify(candidates[0]) + '\nCode: fixture truncated source\n'); return; }
        let selected=candidates;
        if(sql.includes(' AS candidate_key')) {
          selected=candidates.map(row=>({...row,candidate_key:createHash('sha256').update(['rktad',row.source_pixel_id,row.pppid,row.input_hash_type,row.input_hash].join('\0')).digest('hex')})).sort((a,b)=>a.candidate_key.localeCompare(b.candidate_key));
          const after=sql.match(/WHERE candidate_key > '([0-9a-f]{64})'/)?.[1];
          if(after) selected=selected.filter(row=>row.candidate_key>after);
          const limit=Number(sql.match(/LIMIT (\d+)/)?.[1]||selected.length);selected=selected.slice(0,limit);
        }
        res.end(selected.map(JSON.stringify).join('\n') + '\n');
      } else res.end('');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, IDENTITY_SOURCE_CH_URL: `http://127.0.0.1:${server.address().port}`, IDENTITY_SOURCE_CH_PASSWORD: 'fixture-only',
    IDENTITY_HOST_CH_BIN: executable, IDENTITY_HEALTH_FILE: health, IDENTITY_BATCH_SIZE: '1', FIXTURE_DATABASE: stateFile };
  const execute = (args = [], extra = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL('../src/identity-enrich.mjs', import.meta.url).pathname, ...args], { env: { ...env, ...extra } });
    let stdout = '', stderr = '';child.stdout.on('data', data => stdout += data);child.stderr.on('data', data => stderr += data);child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  const run=(args=[],extra={})=>execute(['--checkpoint',checkpoint,...args],extra);
  const backfill=path.join(directory,'backfill.json');
  const runBackfill=(extra={})=>execute(['--backfill','--backfill-state',backfill,'--backfill-cycle','fixture','--backfill-start','2026-01-01T00:00:00Z','--backfill-end','2026-01-02T00:00:00Z','--page-size','1','--max-seconds','1'],extra);
  try { await fn({ run, runBackfill, backfill, checkpoint, health, stateFile, initialCheckpoint, failStream: value => { failStream = value; } }); }
  finally { await new Promise(resolve => server.close(resolve));await rm(directory, { recursive: true, force: true }); }
}

test('full CLI persists matching and not-found rows before checkpoint; repeated runs do not duplicate results', () => fixture(async ({ run, checkpoint, health, stateFile }) => {
  const result = await run();assert.equal(result.code, 0, result.stderr);
  let database = JSON.parse(await readFile(stateFile));assert.equal(database.rows.length, 2);assert.equal(database.inserts, 2);
  assert.deepEqual(database.rows.map(row => row.status), ['success', 'not_found']);
  assert.equal(database.rows[0].payload.email, 'fixture@example.com');assert.equal(database.rows[0].canonical_sha256, hash);
  assert.equal(database.rows[0].profile_pid_all, 'b'.repeat(32));
  assert.ok(JSON.parse(await readFile(checkpoint)).completed_until);
  assert.equal(JSON.parse(await readFile(health)).status, 'ok');
  const again = await run();assert.equal(again.code, 0, again.stderr);
  database = JSON.parse(await readFile(stateFile));assert.equal(database.rows.length, 2);assert.equal(database.inserts, 2);
}));

test('CLI lost write acknowledgement keeps progress uncommitted and safely resumes already written rows', () => fixture(async ({ run, checkpoint, health, stateFile, initialCheckpoint }) => {
  const failed = await run([], { FIXTURE_ACK_FAIL: '1' });assert.notEqual(failed.code, 0);
  assert.deepEqual(JSON.parse(await readFile(checkpoint)), initialCheckpoint);
  assert.equal(JSON.parse(await readFile(health)).status, 'failed');
  const resumed = await run();assert.equal(resumed.code, 0, resumed.stderr);
  const database = JSON.parse(await readFile(stateFile));assert.equal(database.rows.length, 2);assert.equal(database.inserts, 2);
}));

test('CLI source interruption after a saved batch does not skip the unsaved remainder', () => fixture(async ({ run, checkpoint, stateFile, failStream, initialCheckpoint }) => {
  failStream(true);const failed = await run();assert.notEqual(failed.code, 0);
  assert.deepEqual(JSON.parse(await readFile(checkpoint)), initialCheckpoint);
  assert.equal(JSON.parse(await readFile(stateFile)).rows.length, 1);
  failStream(false);const resumed = await run();assert.equal(resumed.code, 0, resumed.stderr);
  const database = JSON.parse(await readFile(stateFile));assert.equal(database.rows.length, 2);assert.equal(database.inserts, 2);
}));

test('missing deployed checkpoint cannot silently bootstrap past older work', () => fixture(async ({ run, checkpoint, stateFile }) => {
  await rm(checkpoint);const result = await run();assert.notEqual(result.code, 0);assert.match(result.stderr, /checkpoint is missing/);
  assert.equal(JSON.parse(await readFile(stateFile)).rows.length, 0);await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
}));

test('optional health-state failure cannot pause successful resolution or checkpoint progress', () => fixture(async ({ run, checkpoint, health, stateFile, initialCheckpoint }) => {
  await mkdir(health);
  const result = await run();assert.equal(result.code, 0, result.stderr);assert.match(result.stderr, /health state unavailable/);
  assert.equal(JSON.parse(await readFile(stateFile)).rows.length, 2);
  assert.notEqual(JSON.parse(await readFile(checkpoint)).completed_until, initialCheckpoint.completed_until);
}));


test('backfill CLI resumes lost acknowledgement and leaves incremental checkpoint unchanged', () => fixture(async ({ runBackfill, backfill, checkpoint, stateFile, initialCheckpoint }) => {
  const failed=await runBackfill({FIXTURE_ACK_FAIL:'1'});assert.notEqual(failed.code,0);
  let progress=JSON.parse(await readFile(backfill));assert.equal(progress.pages,0);assert.equal(progress.cursor,'');
  for(let i=0;i<8 && progress.status!=='complete';i++) {
    const result=await runBackfill();assert.equal(result.code,0,result.stderr);
    progress=JSON.parse(await readFile(backfill));
  }
  assert.equal(progress.status,'complete');assert.equal(progress.totals.seen,2);
  const database=JSON.parse(await readFile(stateFile));assert.equal(database.rows.length,2);assert.equal(database.inserts,2);
  assert.deepEqual(JSON.parse(await readFile(checkpoint)),initialCheckpoint);
}));
