import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { BOT_SIGNATURES, botSignature, humanEventSQL } from '../src/bot-policy.mjs';
import { createListener } from '../src/server.mjs';
import { rawRow, organizedRow, payloadRow } from '../src/transform.mjs';
import { verifyEnforcement, audit, probeRequest } from '../scripts/bot-guard.mjs';

test('only reviewed complete automation tokens match; ordinary browser/device names stay allowed', () => {
  for (const token of BOT_SIGNATURES) {
    for (const ua of [token, `${token}/1.0`, `Mozilla/5.0 (compatible; ${token}/1.0; +https://example.invalid)`]) assert.equal(botSignature(ua),token);
    assert.equal(botSignature(`Not${token}Browser`),null);
  }
  for (const ua of ['', 'Mozilla/5.0 (Android; CUBOT X70) Chrome/156.0 Safari/537.36', 'Mozilla/5.0 (RobotShop Customer App)', 'curl/8.0', 'Mozilla/5.0']) assert.equal(botSignature(ua), null);
  assert.equal(botSignature('Mozilla/5.0', '"HeadlessChrome";v="154"'), 'HeadlessChrome');
  assert.throws(() => humanEventSQL('x; DROP TABLE y'));
  assert.ok(humanEventSQL('events.user_agent').startsWith('NOT match(lower(events.user_agent)'));
  assert.throws(() => humanEventSQL('events.user_agent OR 1'));
});

test('bot GET/POST bodies never reach capture/replay; healthy browsers retain the pixel', async t => {
  const logDir = await mkdtemp(path.join(os.tmpdir(),'bot-policy-'));
  const listener = await createListener({ logDir, logMaxBytes:1048576, maxBodyBytes:1048576, responseMode:'pixel', pixelGeoAllow:['US'] });
  await new Promise(resolve => listener.server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { await listener.close(); await rm(logDir,{recursive:true,force:true}); });
  const url = `http://127.0.0.1:${listener.server.address().port}`;
  const probes = await verifyEnforcement(probeRequest, url);
  assert.equal(probes.blocked_probes, BOT_SIGNATURES.length*2);
  for (const host of ['cdn.rktad.com','fortnum.leadpipe.com']) {
    const response = await probeRequest(url+'/id?private-query=secret', { method:'POST', headers:{Host:host,'User-Agent':'OAI-SearchBot/1.0'}, body:'private-email-hash-secret' });
    assert.equal(response.status,403);assert.equal(await response.text(),'');
  }
  await listener.writer.close();
  const records=(await Promise.all((await readdir(logDir)).map(f=>readFile(path.join(logDir,f),'utf8')))).join('').trim().split('\n').map(JSON.parse);
  const blocked=records.filter(r=>r.event==='bot_blocked');
  assert.equal(blocked.length, BOT_SIGNATURES.length*2+2);
  assert.ok(!JSON.stringify(blocked).includes('secret'));
  for(const record of blocked) for(const transform of [rawRow,organizedRow,payloadRow]) assert.equal(transform(record),null);
  assert.equal(records.filter(r=>r.event!=='bot_blocked').length,2);
});

test('hourly checks fail closed on ineffective blocking and queue unknown UAs without promotion',async()=>{
  await assert.rejects(()=>verifyEnforcement(async()=>new Response('',{status:200})),/probe failed/);
  const result=await audit({verify:async()=>({blocked_probes:18,browser_controls:2}),read:async sql=>{
    assert.ok(sql.includes('LIMIT 50'));return [{user_agent:'UnreviewedNewBot/1',requests:99999}];
  }});
  assert.equal(result.candidates_for_review.length,1);
  assert.ok(!result.signatures.includes('UnreviewedNewBot'));
});
