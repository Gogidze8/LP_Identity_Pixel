import { spawn } from 'node:child_process';
import { readFile, appendFile } from 'node:fs/promises';
import { atomicObservation } from '../src/identity-checkpoint.mjs';
import { readBackfill } from '../src/identity-backfill.mjs';
import { loadBackfillSchedule, persistBackfillSchedule, backfillPlan, startBackfillPlan, finishBackfillSlice, backfillArguments } from '../src/identity-scheduler.mjs';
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
 stateWrites=stateWrites.then(()=>atomicObservation('/app/state/scheduler.json',snapshot));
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
const backfillScheduleFile = '/app/state/backfill-schedule.json';
let backfillSchedule = await loadBackfillSchedule(backfillScheduleFile);
const backfillRequest = process.env.IDENTITY_BACKFILL_REQUEST || '';
if (backfillRequest.length > 150) throw new Error('IDENTITY_BACKFILL_REQUEST is too long');
const backfillRequestSource = process.env.IDENTITY_BACKFILL_REQUEST_SOURCE || 'results';
if (!['results','observations'].includes(backfillRequestSource)) throw new Error('Invalid IDENTITY_BACKFILL_REQUEST_SOURCE');
const backfillHashTable = process.env.IDENTITY_BACKFILL_REQUEST_HASH_TABLE || '';
if (backfillHashTable && !/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(backfillHashTable)) throw new Error('Invalid IDENTITY_BACKFILL_REQUEST_HASH_TABLE');
if (backfillHashTable && backfillRequestSource !== 'results') throw new Error('Requested hash table requires results backfill');
const backfillPageSize = Number(process.env.IDENTITY_BACKFILL_PAGE_SIZE || 5000);
if (!Number.isSafeInteger(backfillPageSize) || backfillPageSize < 1 || backfillPageSize > 10000) throw new Error('Invalid IDENTITY_BACKFILL_PAGE_SIZE');
async function saveBackfillSchedule(value) { backfillSchedule=await persistBackfillSchedule(backfillScheduleFile,backfillSchedule,value); }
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
  const deadline=Date.now()+300000;
  const code=await run('identity-enrich','src/identity-enrich.mjs',['--since-minutes','30','--checkpoint','/app/state/progress.json']);
  // Historical work yields to live catch-up and never runs concurrently with it.
  const incremental=JSON.parse(await readFile('/app/state/progress.json','utf8'));
  if(code!==0 || Date.now()-Date.parse(incremental.completed_until)>10*60000) return;
  if(process.env.IDENTITY_FORM_INBOX && deadline-Date.now()>90000) {
    const formCode=await run('identity-forms','src/form-resolver.mjs');
    if(formCode===0 && process.env.IDENTITY_FORM_RETURN_START && deadline-Date.now()>100000) {
      const returnCode=await run('identity-form-returns','src/form-returns.mjs');
      if (!stopping && returnCode===0 && process.env.IDENTITY_PRIMARY_START && deadline-Date.now()>75000) {
        await run('identity-primary','src/primary-resolver.mjs');
      }
    }
  }
  while(!stopping && deadline-Date.now()>30000) {
   const plan=backfillPlan(backfillSchedule,{request:backfillRequest,requestSource:backfillRequestSource,hashTable:backfillHashTable});
   if(!plan) break;
   await saveBackfillSchedule(startBackfillPlan(backfillSchedule,plan));
   const seconds=Math.min(90,Math.max(1,Math.floor((deadline-Date.now()-15000)/1000)));
   const exitCode=await run('identity-backfill','src/identity-enrich.mjs',backfillArguments(plan,{maxSeconds:seconds,pageSize:backfillPageSize}),
     {IDENTITY_HEALTH_FILE:'/app/state/backfill-health.json'});
   let progress=null;
   try { progress=await readBackfill(plan.file); } catch { /* a bad checkpoint is a failed slice, never completed history */ }
   await saveBackfillSchedule(finishBackfillSlice(backfillSchedule,plan,{code:exitCode,progress}));
   if(exitCode!==0 || !progress || progress.cycle!==plan.cycle) break;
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
