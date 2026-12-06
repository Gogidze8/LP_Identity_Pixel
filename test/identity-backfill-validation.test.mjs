import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readBackfill, runBackfill } from '../src/identity-backfill.mjs';
import { resolveWindow, readConfig } from '../src/identity-enrich.mjs';

const start='2026-11-20T00:00:00.000Z', end='2026-11-21T00:00:00.000Z';
const key=n=>n.toString(16).padStart(64,'0');
async function fixture(fn) {
  const directory=await mkdtemp(path.join(os.tmpdir(),'identity-backfill-independent-'));
  try { await fn(path.join(directory,'progress.json')); }
  finally { await rm(directory,{recursive:true,force:true}); }
}
const opts=file=>({file,cycle:'independent',revision:'a'.repeat(64),source:'results',start,end,
  pageSize:2,budgetMs:0,discoverStart:async()=>start});
const ack=(n,last)=>({seen:n,inserted:n,skipped:0,invalid:0,errors:0,last_candidate_key:last});

test('valid-looking but incorrect backfill result key fails before any enrichment writes',async()=>{
  let writes=0;
  async function* rows() {
    yield {source_pixel_id:'5d81440d-520a-48e0-966f-ffa240bcb832',pppid:'one-page',
      input_hash_type:'md5',input_hash:'a'.repeat(32),observed_at:'2026-11-20 12:00:00.000',
      custom_params:'{}',candidate_key:'0'.repeat(64)};
  }
  await assert.rejects(resolveWindow({start,end,bufferCandidates:true,limit:2,backfillCursor:''},readConfig({}),[],{
    rows,processBatch:async()=>{writes++;},
  }),/key|identity|cursor/i);
  assert.equal(writes,0);
});

test('corrupted persisted page bounds cannot bypass safe limits on resume',()=>fixture(async file=>{
  await runBackfill({...opts(file),runPage:async()=>ack(2,key(2))});
  const good=JSON.parse(await readFile(file,'utf8'));
  for(const delta of [{page_size:0},{page_size:10001},{window_minutes:0},{pages:-1},
      {totals:{...good.totals,seen:-1}},{totals:{...good.totals,inserted:1.5}}]) {
    const text=JSON.stringify({...good,...delta});await writeFile(file,text);
    await assert.rejects(readBackfill(file),/Invalid|invalid/);
    assert.equal(await readFile(file,'utf8'),text,'validation must not reset corrupt progress');
  }
}));

test('keyset recovery does not skip remaining targets when acknowledged matches leave the result filter',()=>fixture(async file=>{
  const pending=new Set([key(1),key(2),key(3),key(4),key(5)]);
  let failAck=true;const touched=[];
  const runPage=async page=>{
    const selected=[...pending].filter(value=>value>page.backfillCursor).sort().slice(0,page.limit);
    for(const value of selected){pending.delete(value);touched.push(value);}
    if(failAck){failAck=false;throw new Error('acknowledgement lost after durable profile result');}
    return ack(selected.length,selected.at(-1)||'');
  };
  await assert.rejects(runBackfill({...opts(file),runPage}),/acknowledgement lost/);
  assert.equal((await readBackfill(file)).cursor,'');
  assert.equal((await runBackfill({...opts(file),runPage})).complete,false);
  assert.equal((await readBackfill(file)).cursor,key(4));
  assert.equal((await runBackfill({...opts(file),runPage})).complete,true);
  assert.equal(pending.size,0);
  assert.deepEqual(touched,[key(1),key(2),key(3),key(4),key(5)]);
}));
