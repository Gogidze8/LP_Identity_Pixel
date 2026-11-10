import { spawn } from 'node:child_process';
import { readFile, appendFile } from 'node:fs/promises';
import { atomicState } from '../src/identity-checkpoint.mjs';
// Refuse to advance production checkpoints against an incompletely restored DB.
if (process.env.IDENTITY_REQUIRE_READY === '1') {
  const ready = JSON.parse(await readFile('/app/state/dataset-ready.json', 'utf8'));
  if (ready.verified !== true) throw new Error('Standalone dataset is not verified');
}
let stopping = false;
const active = new Set();
let stateWrites = Promise.resolve();
const state = { started_at: new Date().toISOString(), jobs: {}, running: {} };
function persist() {
 const snapshot=JSON.parse(JSON.stringify({...state, heartbeat:new Date().toISOString()}));
 stateWrites=stateWrites.then(()=>atomicState('/app/state/scheduler.json',snapshot));
 return stateWrites;
}
const heartbeat = setInterval(() => { persist().catch(error => { console.error(error); process.exitCode = 1; }); }, 15000);
for (const signal of ['SIGTERM','SIGINT']) process.on(signal, () => { stopping = true; for (const child of active) child.kill('SIGTERM'); });
async function run(name, script, args = [], env = {}) {
  if (stopping) return;
  state.running[name] = true; await persist();
  const started = new Date().toISOString();
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...env }, stdio: ['ignore','pipe','pipe'] });
    active.add(child);
    // Append directly to private per-job logs; no secrets are logged by the jobs.
    let writes = Promise.resolve();
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      writes = writes.then(() => appendFile(`/app/logs/${name}.log`, chunk, { mode: 0o600 }));
      writes.catch(() => child.kill('SIGTERM'));
    });
    child.on('error', reject);
    child.on('close', code => { active.delete(child); writes.then(() => resolve(code ?? 128), reject); });
  });
  delete state.running[name];
  state.jobs[name] = { started, finished: new Date().toISOString(), exit_code: code };
  console.log(JSON.stringify({ job: name, ...state.jobs[name] })); await persist();
  return code;
}
let lastBackfill;
try { lastBackfill = JSON.parse(await readFile('/app/state/backfill-schedule.json','utf8')).day; }
catch { lastBackfill = new Date().toISOString().slice(0,10); await atomicState('/app/state/backfill-schedule.json',{day:lastBackfill}); }
async function loop(task) {
 while (!stopping) {
  const started=Date.now(); await task();
  while (!stopping && Date.now()-started<300000) await new Promise(resolve=>setTimeout(resolve,1000));
 }
}
// Replay and monitoring must keep running even during a long historical backfill.
await Promise.all([
 loop(()=>run('ingest','src/ingest.mjs',['--all-history','--checkpoint','/app/logs/ingest-checkpoint.json','--max-records','50000','--max-seconds','180'],{CH_USER:process.env.REPLAY_CH_USER,CH_PASSWORD:process.env.REPLAY_CH_PASSWORD})),
 loop(async()=>{
  await run('identity-enrich','src/identity-enrich.mjs',['--since-minutes','30','--checkpoint','/app/state/progress.json']);
  const now=new Date(),day=now.toISOString().slice(0,10);
  if (!stopping && day!==lastBackfill && now.getUTCHours()*60+now.getUTCMinutes()>=197) {
   const code=await run('identity-backfill','src/identity-enrich.mjs',['--backfill']);
   if(code===0) {lastBackfill=day;await atomicState('/app/state/backfill-schedule.json',{day});}
  }
 }),
 loop(async()=>{
  await run('leg-health','scripts/leg_health.mjs');
  if(process.env.PIXEL_ID_BASELINE) await run('identification-report','scripts/pixel_identification_report.mjs',['--minutes','60','--grace-seconds','120','--compare',process.env.PIXEL_ID_BASELINE,'--summary']);
  await run('identity-health','scripts/identity_health.mjs');
 })
]);
clearInterval(heartbeat);
await persist();
