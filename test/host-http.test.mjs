import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {hostQuery} from '../src/identity-enrich.mjs';
test('scoped graph HTTP uses header auth and rejects failed or late-error inserts',async t=>{
 let mode='ok';
 const server=http.createServer(async(req,res)=>{
  assert.equal(req.headers['x-clickhouse-user'],'fixture');
  assert.equal(req.headers['x-clickhouse-key'],'fixture-secret');
  const url=new URL(req.url,'http://local');
  assert.equal(url.searchParams.get('async_insert'),'0');
  assert.equal(url.searchParams.get('wait_end_of_query'),'1');
  assert.equal(url.searchParams.has('password'),false);
  for await (const chunk of req) {}
  res.writeHead(mode==='denied'?403:200);res.end(mode==='late'?'Code: 241 late failure':mode==='denied'?'access denied':url.searchParams.has('query')?'':'1\n');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const c={hostHttpUrl:`http://127.0.0.1:${server.address().port}`,hostUser:'fixture',hostPassword:'fixture-secret'};
 assert.equal(await hostQuery('SELECT 1',c),'1\n');
 assert.equal(await hostQuery('INSERT INTO fixture.t FORMAT JSONEachRow',c,'{}\n'),'');
 mode='late';await assert.rejects(hostQuery('INSERT INTO fixture.t FORMAT JSONEachRow',c,'{}\n'),/late failure/);
 mode='denied';await assert.rejects(hostQuery('SELECT 1',c),/403/);
});
