import test from 'node:test';
import assert from 'node:assert/strict';
import { retainFirstObservation } from '../src/identity-enrich.mjs';
const id='a'.repeat(64), config={resultTable:'pixel.identity_results_v1'};
test('later backfill windows retain earliest stored time and associated custom parameters',async()=>{
 const candidate={sourceResultId:id,observedAt:'2026-12-05 12:00:00.000',customParams:{visit:'later'}};
 const existing=new Map([[id,{observed_at:'2026-12-01 10:00:00.000',result_version:'9',custom_params_json:'{"visit":"original"}'}]]);
 await retainFirstObservation([candidate],existing,config,async()=>{throw new Error('unnecessary query')});
 assert.equal(candidate.observedAt,'2026-12-01 10:00:00.000');assert.deepEqual(candidate.customParams,{visit:'original'});
});
test('an earlier discovered observation can move first-seen backwards with its own parameters',async()=>{
 const candidate={sourceResultId:id,observedAt:'2026-11-30 12:00:00.000',customParams:{visit:'earlier'}};
 await retainFirstObservation([candidate],new Map([[id,{observed_at:'2026-12-01 10:00:00.000',result_version:'9'}]]),config,async()=>{throw new Error('unnecessary query')});
 assert.equal(candidate.observedAt,'2026-11-30 12:00:00.000');assert.deepEqual(candidate.customParams,{visit:'earlier'});
});
test('metadata-only hydration checks version and refuses a concurrent change',async()=>{
 const candidate={sourceResultId:id,observedAt:'2026-12-05 12:00:00.000',customParams:{}};
 const existing=new Map([[id,{observed_at:'2026-12-01 10:00:00.000',result_version:'9'}]]);
 await assert.rejects(retainFirstObservation([candidate],existing,config,async()=>[{source_result_id:id,result_version:'10',custom_params_json:'{}'}]),/changed/);
 await retainFirstObservation([candidate],existing,config,async()=>[{source_result_id:id,result_version:'9',custom_params_json:'{"x":1}'}]);
 assert.deepEqual(candidate.customParams,{x:1});
});
