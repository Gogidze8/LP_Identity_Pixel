import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readBackfill, runBackfill } from '../src/identity-backfill.mjs';
import { backfillPlan, startBackfillPlan, finishBackfillSlice, loadBackfillSchedule, backfillArguments } from '../src/identity-scheduler.mjs';
import { sourceResultId } from '../src/identity-enrich-core.mjs';
import { candidateSql, parseArguments, readConfig, resolveWindow, shouldSkip } from '../src/identity-enrich.mjs';

const start='2026-11-20T00:00:00.000Z', end='2026-11-21T00:00:00.000Z';
const key=n=>n.toString(16).padStart(64,'0');
async function fixture(fn) {
 const directory=await mkdtemp(path.join(os.tmpdir(),'identity-backfill-'));
 try { await fn(path.join(directory,'backfill.json')); } finally { await rm(directory,{recursive:true,force:true}); }
}
function config(file, extra={}) {return {file,cycle:'fixture',revision:'a'.repeat(64),start,end,source:'results',pageSize:2,budgetMs:0,discoverStart:async()=>start,...extra};}
const ack=(n,last)=>({seen:n,inserted:n,skipped:0,invalid:0,errors:0,last_candidate_key:last});

test('lost acknowledgement never advances historical cursor, and retry resumes without touching incremental state',()=>fixture(async file=>{
 let calls=0;
 await assert.rejects(runBackfill(config(file,{runPage:async()=>{calls++;throw Error('ACK lost');}})),/ACK lost/);
 const failed=await readBackfill(file);assert.equal(failed.cursor,'');assert.equal(failed.pages,0);assert.equal(failed.status,'running');
 const resumed=await runBackfill(config(file,{runPage:async page=>{assert.equal(page.backfillCursor,'');return ack(2,key(2));}}));
 assert.equal(resumed.complete,false);assert.equal((await readBackfill(file)).cursor,key(2));assert.equal(calls,1);
 const finished=await runBackfill(config(file,{runPage:async page=>{assert.equal(page.backfillCursor,key(2));return ack(1,key(3));}}));
 assert.equal(finished.complete,true);assert.equal(finished.totals.seen,3);assert.equal(finished.total_pages,2);
}));

test('unacknowledged, invalid and nonadvancing pages preserve last acknowledged checkpoint',()=>fixture(async file=>{
 await runBackfill(config(file,{runPage:async()=>ack(2,key(2))}));
 const before=await readFile(file,'utf8');
 for(const stats of [{...ack(2,key(4)),inserted:1},{...ack(2,key(4)),invalid:1},ack(2,key(2)),ack(3,key(5))]) {
  await assert.rejects(runBackfill(config(file,{runPage:async()=>stats})),/unacknowledged|cursor/);
  assert.equal(await readFile(file,'utf8'),before);
 }
}));

test('bounded source windows resume pages and complete only after the final empty/full-page boundary',()=>fixture(async file=>{
 let tick=Date.parse(end);const opts=config(file,{source:'observations',windowMinutes:720,now:()=>tick,runPage:async()=>ack(0,'')});
 await runBackfill(opts);let state=await readBackfill(file);assert.equal(state.window_start,'2026-11-20T12:00:00.000Z');assert.equal(state.status,'running');
 await runBackfill({...opts,runPage:async()=>ack(2,key(2))});state=await readBackfill(file);assert.equal(state.cursor,key(2));assert.equal(state.status,'running');
 await runBackfill(opts);state=await readBackfill(file);assert.equal(state.status,'complete');assert.equal(state.totals.seen,2);
 const done=await runBackfill({...opts,runPage:async()=>{throw Error('must not rerun complete cycle');}});assert.equal(done.pages,0);
}));

test('a new reference revision starts a new recorded cycle; changed scope cannot silently reset the current cycle',()=>fixture(async file=>{
 await runBackfill(config(file,{hashTable:'pixel.recoverable_a',refreshUnmatched:true,runPage:async()=>ack(2,key(2))}));
 await assert.rejects(runBackfill(config(file,{hashTable:'pixel.recoverable_b',refreshUnmatched:true,runPage:async()=>ack(0,'')})),/options changed/);
 await assert.rejects(runBackfill(config(file,{cycle:'another',runPage:async()=>ack(0,'')})),/unfinished/);
 await runBackfill(config(file,{revision:'b'.repeat(64),cycle:'new-reference',runPage:async()=>ack(0,'')}));
 const state=await readBackfill(file);assert.equal(state.previous.cursor,key(2));assert.equal(state.previous.cycle,'fixture');assert.equal(state.status,'complete');
}));

test('corrupt backfill and schedule files fail closed rather than replacing progress',()=>fixture(async file=>{
 await writeFile(file,'not json');await assert.rejects(readBackfill(file),/unreadable/);
 await assert.rejects(loadBackfillSchedule(file),/unreadable/);assert.equal(await readFile(file,'utf8'),'not json');
}));

test('bounded candidates are fully drained before enrichment and truncated pages cause no result writes',async()=>{
 let drained=false,writes=0;
 const raw=n=>({source_pixel_id:'5d81440d-520a-48e0-966f-ffa240bcb832',pppid:`page-${n}`,input_hash_type:'md5',input_hash:'a'.repeat(32),observed_at:start,custom_params:'{}',candidate_key:sourceResultId({source:'rktad',sourcePixelId:'5d81440d-520a-48e0-966f-ffa240bcb832',pppid:`page-${n}`,inputHashType:'md5',inputHash:'a'.repeat(32)})});
 const page=[raw(1),raw(2)].sort((a,b)=>a.candidate_key.localeCompare(b.candidate_key));
 async function* rows(){yield page[0];yield page[1];drained=true;}
 const options={start,end,bufferCandidates:true,limit:2,backfillCursor:''};
 const handle=async(batch,_r,_c,_o,stats)=>{assert.equal(drained,true);writes+=batch.length;stats.inserted+=batch.length;};
 const stats=await resolveWindow(options,{...readConfig({}),batchSize:1},[],{rows,processBatch:handle});
 assert.equal(stats.seen,2);assert.equal(stats.last_candidate_key,page[1].candidate_key);assert.equal(writes,2);
 writes=0;drained=false;
 async function* broken(){yield raw(1);throw Error('socket closed');}
 await assert.rejects(resolveWindow(options,readConfig({}),[],{rows:broken,processBatch:handle}),/socket closed/);assert.equal(writes,0);
});

test('backfill SQL uses stable bounded keyset pages, exact hash filters and current result versions',()=>{
 const parsed=parseArguments(['--backfill','--backfill-source','results','--backfill-hash-table','pixel.recoverable','--refresh-unmatched','--page-size','2500']);
 const sql=candidateSql({...parsed,start,end,limit:parsed.pageSize,backfillCursor:key(2)});
 assert.match(sql,/ifNull\(NOT match\(lower\(user_agent\)/);assert.match(sql,/oai-searchbot/);assert.match(sql,/headlesschrome/);
 assert.match(sql,/FROM pixel.identity_results_v1 FINAL/);assert.match(sql,/source_result_id >/);assert.match(sql,/LIMIT 2500/);
 assert.match(sql,/SELECT toString\(hem_type\),hem FROM pixel.recoverable/);
 assert.match(sql,/status != 'success' OR ifNull\(profile_pid_all,''\)=''/);
 const source=candidateSql({start,end,bufferCandidates:true,limit:2000,backfillCursor:key(2)});
 assert.equal((source.match(/lower\(pixel_id\) AS source_pixel_id/g)||[]).length,2);
 assert.equal((source.match(/received_at >=/g)||[]).length,2);assert.match(source,/WHERE candidate_key >/);assert.match(source,/ORDER BY candidate_key/);
 assert.throws(()=>candidateSql({start,end,bufferCandidates:true,backfillCursor:"'bad"}),/cursor/);
 assert.throws(()=>parseArguments(['--backfill','--backfill-source','results','--backfill-hash-table','pixel.bad;DROP']),/qualified|identifier/);
 assert.throws(()=>parseArguments(['--backfill','--dry-run']),/does not allow/);
});

test('targeted refresh retries email-only and misses while preserving already resolved profiles',()=>{
 const options={refreshUnmatched:true},config={notFoundRetryHours:24};
 assert.equal(shouldSkip({status:'success',profile_pid_all:'profile-id'},options,config),true);
 assert.equal(shouldSkip({status:'success',profile_pid_all:null},options,config),false);
 assert.equal(shouldSkip({status:'not_found',updated_at:new Date().toISOString()},options,config),false);
 assert.equal(shouldSkip({status:'error'},options,config),false);
});

test('daily schedule retains 03:17 UTC intent, resumes across midnight and records only complete cycles',()=>{
 let schedule={day:'2026-12-04'};
 assert.equal(backfillPlan(schedule,{now:Date.parse('2026-12-05T03:16:59Z')}),null);
 const plan=backfillPlan(schedule,{now:Date.parse('2026-12-05T03:17:00Z')});assert.equal(plan.source,'observations');assert.equal(plan.refreshUnmatched,true);
 schedule=startBackfillPlan(schedule,plan);
 schedule=finishBackfillSlice(schedule,plan,{code:0,progress:{cycle:plan.cycle,status:'running'}});assert.equal(schedule.day,'2026-12-04');
 assert.equal(backfillPlan(schedule,{now:Date.parse('2026-12-06T00:01:00Z')}).cycle,plan.cycle);
 schedule=finishBackfillSlice(schedule,plan,{code:0,progress:{cycle:plan.cycle,status:'complete',totals:{seen:10}}});assert.equal(schedule.day,'2026-12-05');assert.equal(schedule.active_daily,undefined);
});

test('failure cooldown survives persisted schedule and cannot block a different requested recovery',()=>{
 const at=Date.parse('2026-12-05T10:00:00Z');let schedule={day:'2026-12-04'};const daily=backfillPlan(schedule,{now:at});
 schedule=startBackfillPlan(schedule,daily);schedule=finishBackfillSlice(schedule,daily,{code:1,now:at});
 assert.equal(backfillPlan(JSON.parse(JSON.stringify(schedule)),{now:at+300000}),null);
 assert.equal(backfillPlan(schedule,{now:at+900000}).cycle,daily.cycle);
 const requested=backfillPlan(schedule,{now:at+1,request:'lookup-v2',hashTable:'pixel.recoverable'});assert.equal(requested.kind,'request');
 assert.ok(backfillArguments(requested).includes('--refresh-unmatched'));
 schedule=startBackfillPlan(schedule,requested);
 schedule=finishBackfillSlice(schedule,requested,{code:0,progress:{cycle:requested.cycle,status:'complete',totals:{seen:2}}});
 assert.equal(schedule.completed_request,'lookup-v2');assert.equal(schedule.day,'2026-12-04');assert.equal(schedule.active_daily.cycle,daily.cycle);
});
