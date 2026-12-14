import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupEventMetadata, retainFirstObservation } from '../src/identity-enrich.mjs';
import { humanEventSQL } from '../src/bot-policy.mjs';
const id='a'.repeat(64), config={resultTable:'pixel.identity_results_v1'};
test('metadata filters by the full page key before evaluating the same bot policy across history', async t => {
  const first = { sourcePixelId: 'site-a', pppid: 'same-page' };
  const other = { sourcePixelId: 'site-b', pppid: 'same-page' };
  let queries = 0;
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    queries++;
    assert.ok(body.includes('FROM pixel_identity.rktad_sync_hit_events_all AS events'));
    assert.ok(body.includes("WHERE correlation_key IN ('site-a:same-page','site-b:same-page') AND "
      + humanEventSQL('events.user_agent')));
    assert.ok(body.includes('SETTINGS move_primary_key_columns_to_end_of_prewhere=0, allow_reorder_prewhere_conditions=0'));
    assert.ok(!body.includes('received_at >='));
    return new Response('{"correlation_key":"site-a:same-page","page_host":"first.example"}\n'
      + '{"correlation_key":"site-b:same-page","page_host":"second.example"}\n');
  });
  const rows = await lookupEventMetadata([first, other, first], { sourceUrl: 'http://fixture.invalid/' });
  assert.equal(queries, 1);
  assert.equal(rows.get('site-a:same-page').page_host, 'first.example');
  assert.equal(rows.get('site-b:same-page').page_host, 'second.example');
});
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
