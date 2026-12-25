import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { BOT_SIGNATURES, BOT_EXACT_USER_AGENTS, AI_AGENT_SIGNATURES, BOT_UA_PATTERN, botSignature, isAiAgent, humanEventSQL } from '../src/bot-policy.mjs';
import { createListener } from '../src/server.mjs';
import { rawRow, organizedRow, payloadRow } from '../src/transform.mjs';
import { verifyEnforcement, audit, probeRequest, NETWORK_PROBES, HEADER_PROBES } from '../scripts/bot-guard.mjs';
import { AutomationFilter, blockedNetwork, headerShape, ReloadLimiter, BLOCKED_NETWORKS } from '../src/bot-networks.mjs';

test('v6 requires the reviewed headers together, and scopes the monitor to its site', () => {
  const filter = new AutomationFilter();
  const probe = label => Object.fromEntries(Object.entries(HEADER_PROBES.find(p => p.label === label).headers)
    .map(([name,value]) => [name.toLowerCase(),value]));
  const chrome = probe('chromium-148');
  assert.equal(filter.match(chrome, 'site.test', '', true), 'chromium-148');
  for (const key of Object.keys(chrome)) {
    assert.equal(filter.match({...chrome, [key]: 'other'}, 'site.test', '', true), null, key);
  }
  const old = probe('hintless-123');
  for (const key of ['accept-language','sec-ch-ua']) {
    assert.equal(filter.match({...old, [key]: 'present'}, 'site.test', '', true), null);
  }
  const monitor = probe('iqor-156');
  for (const site of ['elsewhere.test','iqor.com.evil.test','notiqor.com','']) {
    assert.equal(filter.match(monitor, site, '', true), null);
  }
  assert.equal(filter.match(monitor, 'iqor.com', '', true), 'iqor-156');
});

test('Lounge needs four addresses in two minutes, expires and never tracks other sites', () => {
  let time = 0;
  const filter = new AutomationFilter(() => time);
  const headers = {
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
    'sec-ch-ua': '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
    'sec-fetch-dest': 'script', 'accept-language': 'en-US,en;q=0.9', 'sec-fetch-storage-access': 'active',
  };
  const site = 'loungewagon.com';
  for (let i=0; i<10; i++) {
    assert.equal(filter.match(headers, site, 'same-ip', true), null);
    assert.equal(filter.match(headers, site, String(i), false), null);
    assert.equal(filter.match(headers, 'other.test', String(i), true), null);
  }
  for (const ip of ['a','b']) assert.equal(filter.match(headers, site, ip, true), null);
  time += 120000;
  for (const ip of ['c','d','e']) assert.equal(filter.match(headers, site, ip, true), null);
  assert.equal(filter.match(headers, 'www.'+site, 'f', true), 'lounge-burst');
  assert.equal(filter.match(headers, site, 'd', false), 'lounge-burst');
  assert.equal(filter.match(headers, 'other.test', 'd', true), null);
  assert.equal(filter.match({...headers,'accept-language':'en'}, site, 'd', true), null);
  for (let i=0; i<100; i++) filter.match(headers, site, String(i), true);
  assert.equal(filter.recent.size, 4);
  time += 120000;
  assert.equal(filter.match(headers, site, 'd', false), null);
});

test('v6 also denies direct posts to both identity aliases without recording payloads', async t => {
  const logDir = await mkdtemp(path.join(os.tmpdir(),'bot-forms-'));
  const listener = await createListener({ logDir, logMaxBytes:1048576, maxBodyBytes:1048576, responseMode:'pixel', pixelGeoAllow:['US'] });
  await new Promise(resolve => listener.server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { await listener.close(); await rm(logDir,{recursive:true,force:true}); });
  const url = `http://127.0.0.1:${listener.server.address().port}`;
  for (const Host of ['cdn.rktad.com','fortnum.leadpipe.com']) {
    for (const pathname of ['/id', '/id/']) {
      for (const headers of [...HEADER_PROBES.slice(2).map(p=>p.headers), {'User-Agent':'Mozilla/5.0 telnyx_bot'}]) {
        const response = await probeRequest(url+pathname, {method:'POST',
          headers:{Host, ...headers, 'sec-fetch-dest':'empty'}, body:'private-form-data'});
        assert.equal(response.status,403);
        assert.equal(await response.text(),'');
      }
    }
  }
  await listener.writer.close();
  const text = (await Promise.all((await readdir(logDir)).map(f=>readFile(path.join(logDir,f),'utf8')))).join('');
  assert.ok(!text.includes('private-form-data'));
  assert.equal(text.trim().split('\n').filter(l=>JSON.parse(l).event==='bot_blocked').length,16);
});

test('only reviewed complete automation tokens match; ordinary browser/device names stay allowed', () => {
  for (const token of BOT_SIGNATURES) {
    for (const ua of [token, `${token}/1.0`, `Mozilla/5.0 (compatible; ${token}/1.0; +https://example.invalid)`]) assert.equal(botSignature(ua),token);
    assert.equal(botSignature(`Not${token}Browser`),null);
  }
  for (const ua of ['Mozilla/5.0 (Android; CUBOT X70) Chrome/156.0 Safari/537.36', 'Mozilla/5.0 (RobotShop Customer App)', 'Mozilla/5.0', 'Mozilla/5.0 IdentityGuardProbe/1.0']) assert.equal(botSignature(ua), null);
  // v3: blank/missing and script agents; exact words only match the whole User-Agent.
  for (const [ua, sig] of [['', 'EmptyUserAgent'], ['   ', 'EmptyUserAgent'], [undefined, 'EmptyUserAgent'], ['noua', 'noua'], ['Ruby', 'Ruby'], ['node', 'node'],
    ['Google', 'Google'], ['curl/8.14.1', 'curl'], ['SimGym/1', 'SimGym'], ['AHC/2.1', 'AHC'], ['Python/3.13 aiohttp/3.13.3', 'aiohttp'],
    ['Mozilla/5.0 (Linux; Android 7.0; Moto G (4)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/98.0.4695.0 Mobile Safari/537.36 Chrome-Lighthouse', 'Chrome-Lighthouse'],
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 PTST/261109.195727', 'PTST'],
    ['Mozilla/5.0 (X11; Linux x86_64)  AppleWebKit/537.36 (KHTML, like Gecko; Google Web Preview)  Chrome/157.0.8103.78 Safari/537.36', 'Google Web Preview'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)', 'Claude-User'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 (PhantomJsCloud.com/6.2025.4.20)', 'PhantomJsCloud.com'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Apple/0.1; +http://www.apple.com/)', 'Apple/0.1'],
  ]) assert.equal(botSignature(ua), sig);
  // Real browser apps and the deliberately unblocked ambiguous agents stay allowed.
  for (const ua of ['Google Chrome', 'Ruby Browser 2', 'node-webkit app',
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36 (Ecosia android@156.0.0.0)',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 DuckDuckGo/7 Safari/605.1.15',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 YahooSearch/10.6.3',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Phantom/ios/26.38.1.55538',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.38 Safari/537.36 MaryJaneOS/1.0 (+https://mjos.app)',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) @deepseek-ai/dsh-desktop/0.2.2-rc.3 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  ]) assert.equal(botSignature(ua), null);
  assert.equal(botSignature('Mozilla/5.0', '"HeadlessChrome";v="154"'), 'HeadlessChrome');
  // Observed 2026-12-09 candidates, verbatim, including tokens with a dot, a slash and spaces.
  for (const [ua, token] of [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 AITrainingBot/1.0', 'AITrainingBot'],
    ['SEOUtilsBot/2.19.0 (+https://seoutils.app/bot)', 'SEOUtilsBot'],
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 ID.me-PDOA-Bot/1.0 (+https://id.me)', 'ID.me-PDOA-Bot'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 13_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 (+https://investshield.it/bot)', 'investshield.it/bot'],
    ['Wiretap Labs Domain Validator (+https://wiretaplabs.com/bot/)', 'Wiretap Labs Domain Validator'],
    ['Mozilla/5.0 (compatible; Baiduspider-render/2.0; +http://www.baidu.com/search/spider.html)', 'Baiduspider-render'],
    ['Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36 Robot.alp User Agent 1.0', 'Robot.alp'],
    ['Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.8103.78 Mobile Safari/537.36 (compatible; Google-Safety; +http://www.google.com/bot.html)', 'Google-Safety'],
    ['msl-chat-redteam (Chromium headless)', 'msl-chat-redteam'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.183 Safari/537.36 webtru_crawler', 'webtru_crawler'],
  ]) assert.equal(botSignature(ua), token);
  // A dot in a token is literal, and unreviewed or ordinary agents stay allowed.
  for (const ua of ['IDxme-PDOA-Bot/1.0', 'Robotxalp', 'Brightbot 1.0', 'CenterBot/1.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0]',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  ]) assert.equal(botSignature(ua), null);
  assert.ok(!humanEventSQL().includes('\\') && humanEventSQL().split("'").length === 3);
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
  assert.equal(probes.blocked_probes, (BOT_SIGNATURES.length-AI_AGENT_SIGNATURES.length+BOT_EXACT_USER_AGENTS.length+NETWORK_PROBES.length+HEADER_PROBES.length)*2);
  for (const host of ['cdn.rktad.com','fortnum.leadpipe.com']) {
    const response = await probeRequest(url+'/id?private-query=secret', { method:'POST', headers:{Host:host,'User-Agent':'AITrainingBot/1.0'}, body:'private-email-hash-secret' });
    assert.equal(response.status,403);assert.equal(await response.text(),'');
  }
  await listener.writer.close();
  const records=(await Promise.all((await readdir(logDir)).map(f=>readFile(path.join(logDir,f),'utf8')))).join('').trim().split('\n').map(JSON.parse);
  const blocked=records.filter(r=>r.event==='bot_blocked');
  assert.equal(blocked.length, (BOT_SIGNATURES.length-AI_AGENT_SIGNATURES.length+BOT_EXACT_USER_AGENTS.length+NETWORK_PROBES.length+HEADER_PROBES.length)*2+2);
  assert.equal(blocked.filter(r => r.bot_signature.startsWith('Network:')).length, NETWORK_PROBES.length*2);
  assert.equal(blocked.filter(r => r.bot_signature.startsWith('Headers:')).length, HEADER_PROBES.length*2);
  assert.ok(!JSON.stringify(blocked).includes('secret'));
  for(const record of blocked) for(const transform of [rawRow,organizedRow,payloadRow]) assert.equal(transform(record),null);
  assert.equal(records.filter(r=>r.event!=='bot_blocked').length,4);
});

test('hourly checks fail closed on ineffective blocking and queue unknown UAs without promotion',async()=>{
  await assert.rejects(()=>verifyEnforcement(async()=>new Response('',{status:200})),/probe failed/);
  const result=await audit({verify:async()=>({blocked_probes:18,browser_controls:2}),read:async sql=>{
    assert.ok(sql.includes('LIMIT 50'));return [{user_agent:'UnreviewedNewBot/1',requests:99999}];
  }});
  assert.equal(result.candidates_for_review.length,1);
  assert.ok(!result.signatures.includes('UnreviewedNewBot'));
});

test('behaviour-proven networks are blocked by label; neighbours and other Meta ranges are not', () => {
  for (const [ip, label] of [['222.141.5.20','cn-scanner-farm'], ['43.173.180.9','sg-scanner-farm'], ['161.120.188.250','sg-scanner-farm'],
    ['2a03:2880:f812:d::1','meta-crawler'], ['199.127.148.131','iqor-monitor'], ['216.198.18.183','spacewell-burst'],
    ['205.169.39.58','hintless-multisite-chrome'], ['34.123.170.104','hintless-multisite-chrome'],
    ['202.46.61.7','cn-scanner-farm-2'], ['202.46.62.250','cn-scanner-farm-2']]) assert.equal(blockedNetwork(ip), label);
  for (const ip of ['222.141.6.1', '161.120.176.1', '2a03:2880:ff::1', '2a03:2880:31ff::5', '199.127.146.20', '216.198.18.17',
    '74.125.217.35', '46.205.196.108', '8.8.8.8', '202.46.60.1', '202.46.63.1', '', 'not-an-ip', undefined, '1.2.3.4, 5.6.7.8']) assert.equal(blockedNetwork(ip), null);
  assert.ok(BLOCKED_NETWORKS.every(n => n.cidrs.length > 0));
});

test('reload limiter blocks only a sustained loop of one site from one IP, then for 24 hours', () => {
  let t = Date.UTC(2026, 11, 9, 12, 0, 0);
  const limiter = new ReloadLimiter({ now: () => t });
  for (let i = 0; i < 1000; i++) assert.equal(limiter.hit('154.7.70.236', 'example.com'), false);
  assert.equal(limiter.hit('154.7.70.236', 'other.example'), false); // another site from the same IP
  assert.equal(limiter.hit('10.0.0.1', 'example.com'), false);      // another IP on the same site
  assert.equal(limiter.hit('154.7.70.236', 'example.com'), true);    // load 1,001 within the hour
  t += 23 * 3600000; assert.equal(limiter.hit('154.7.70.236', 'example.com'), true);
  t += 2 * 3600000; assert.equal(limiter.hit('154.7.70.236', 'example.com'), false); // penalty over, counting restarts
  // A steady human-busy office (620/hour, every hour) is never blocked: the window slides.
  const office = new ReloadLimiter({ now: () => t });
  for (let h = 0; h < 30; h++) for (let i = 0; i < 620; i++) { t += 3600000 / 620; assert.equal(office.hit('208.67.156.34', 'iqor.example'), false); }
  assert.equal(new ReloadLimiter().hit(null, 'x'), false); // no client IP: never limited
});

test('capture refuses listed networks and sustained reload loops, and records no IP', async t => {
  const logDir = await mkdtemp(path.join(os.tmpdir(),'bot-net-'));
  const listener = await createListener({ logDir, logMaxBytes:1048576, maxBodyBytes:1048576, responseMode:'pixel', pixelGeoAllow:['US'], reloadLimit:{ limit:3 } });
  await new Promise(resolve => listener.server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { await listener.close(); await rm(logDir,{recursive:true,force:true}); });
  const url = `http://127.0.0.1:${listener.server.address().port}/sync/resolve`;
  const browser = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
  const get = async (ip, referer) => (await probeRequest(url, { headers: { Host:'cdn.rktad.com', 'User-Agent':browser, 'CF-IPCountry':'US', 'CF-Connecting-IP':ip, ...(referer ? { Referer: referer } : {}) } })).status;
  assert.equal(await get('222.141.5.9'), 403);
  assert.equal(await get('198.51.100.7'), 200);
  for (let i = 0; i < 3; i++) assert.equal(await get('198.51.100.8', 'https://shop.example/p'), 200);
  assert.equal(await get('198.51.100.8', 'https://shop.example/other'), 403);
  assert.equal(await get('198.51.100.8', 'https://another.example/'), 200);
  await listener.writer.close();
  const text = (await Promise.all((await readdir(logDir)).map(f=>readFile(path.join(logDir,f),'utf8')))).join('');
  const blocked = text.trim().split('\n').map(JSON.parse).filter(r => r.event === 'bot_blocked');
  assert.deepEqual(blocked.map(r => r.bot_signature).sort(), ['Network:cn-scanner-farm', 'ReloadLimit']);
  for (const record of blocked) assert.ok(!JSON.stringify(record).includes('198.51.100') && !JSON.stringify(record).includes('222.141'));
});

test('request-shape rules match only the reviewed scraper shapes; real browsers and other paths pass', async t => {
  const chrome = v => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
  const page = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';
  const hints = '"Chromium";v="154", "Google Chrome";v="154", "Not-A.Brand";v="99"';
  // Blocked shapes, as observed.
  assert.equal(headerShape({ userAgent: chrome('154.0.0.0'), accept: page, secChUa: hints, referer: 'https://fabricdepot.com/' }), 'script-scraper');
  assert.equal(headerShape({ userAgent: chrome('130.0.0.0'), accept: page }), 'script-scraper');
  assert.equal(headerShape({ userAgent: chrome('139.0.7258.139'), accept: '*/*' }), 'renderer-139');
  // Real browsers: script loads with Sec-Fetch, page-style Accept with Sec-Fetch (iOS/iframes),
  // old Safari without Sec-Fetch, Firefox, a missing Accept, Chrome 139 with hints or a Referer.
  for (const h of [
    { userAgent: chrome('158.0.0.0'), accept: '*/*', secFetchSite: 'cross-site', secChUa: hints, referer: 'https://shop.example/' },
    { userAgent: chrome('158.0.0.0'), accept: page, secFetchSite: 'cross-site', secChUa: hints },
    { userAgent: chrome('158.0.0.0'), accept: page, secFetchSite: '', secChUa: hints },
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1', accept: page },
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/158.0.0.0 Mobile/15E148 Safari/604.1', accept: page },
    { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0', accept: page },
    { userAgent: chrome('79.0.3945.130'), accept: page },
    { userAgent: chrome('158.0.0.0') },
    { userAgent: chrome('139.0.7258.139'), secChUa: '"Chromium";v="139"' },
    { userAgent: chrome('139.0.7258.139'), referer: 'https://shop.example/' },
    { userAgent: chrome('139.0.7258.1390') }, {}, { userAgent: null, accept: null },
  ]) assert.equal(headerShape(h), null, JSON.stringify(h));

  const logDir = await mkdtemp(path.join(os.tmpdir(),'bot-shape-'));
  const listener = await createListener({ logDir, logMaxBytes:1048576, maxBodyBytes:1048576, responseMode:'pixel', pixelGeoAllow:['US'] });
  await new Promise(resolve => listener.server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { await listener.close(); await rm(logDir,{recursive:true,force:true}); });
  const base = `http://127.0.0.1:${listener.server.address().port}`;
  const send = async (route, headers, method = 'GET', body) =>
    (await probeRequest(base + route, { method, body, headers: { Host:'cdn.rktad.com', 'CF-IPCountry':'US', 'CF-Connecting-IP':'198.51.100.9', ...headers } })).status;
  assert.equal(await send('/sync/resolve', { 'User-Agent': chrome('154.0.0.0'), Accept: page }), 403);
  assert.equal(await send('/sync/resolve', { 'User-Agent': chrome('139.0.7258.139') }), 403);
  // Same IP, real browser headers: allowed. Other identity paths are not judged by shape.
  assert.equal(await send('/sync/resolve', { 'User-Agent': chrome('154.0.0.0'), Accept: '*/*', 'Sec-Fetch-Site': 'cross-site', 'sec-ch-ua': hints }), 200);
  assert.notEqual(await send('/id', { 'User-Agent': chrome('154.0.0.0'), Accept: page }, 'POST', '{}'), 403);
  await listener.writer.close();
  const text = (await Promise.all((await readdir(logDir)).map(f=>readFile(path.join(logDir,f),'utf8')))).join('');
  const blocked = text.trim().split('\n').map(JSON.parse).filter(r => r.event === 'bot_blocked');
  assert.deepEqual(blocked.map(r => r.bot_signature).sort(), ['Headers:renderer-139', 'Headers:script-scraper']);
  assert.ok(!text.split('\n').filter(l => l.includes('bot_blocked')).join('').includes('198.51.100'));
});

test('v5 tokens block the reviewed self-declared agents', () => {
  assert.equal(botSignature('CodeStringers-research'), 'CodeStringers-research');
  assert.equal(botSignature('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 SendsitiveBot/1.0 (+https://www.example)'), 'SendsitiveBot');
  assert.equal(botSignature('Mozilla/5.0 CodeStringers-researcher/2'), null);
});

test('declared AI agents reach capture on every identity path but stay excluded from identification', async t => {
  for (const token of AI_AGENT_SIGNATURES) {
    assert.ok(isAiAgent(`Mozilla/5.0 (compatible; ${token}/1.0)`), token);
    assert.ok(new RegExp(BOT_UA_PATTERN).test(`${token}/1.0`.toLowerCase()), token);
    assert.ok(!isAiAgent(`Not${token}Browser`), token);
  }
  for (const ua of ['curl/8.14.1', 'HeadlessChrome/154.0', 'AITrainingBot/1.0', 'my-personal-agents/1.0', '', undefined]) assert.equal(isAiAgent(ua), false);
  const logDir = await mkdtemp(path.join(os.tmpdir(),'bot-agent-'));
  const listener = await createListener({ logDir, logMaxBytes:1048576, maxBodyBytes:1048576, responseMode:'pixel', pixelGeoAllow:['US'], reloadLimit:{ limit:3 } });
  await new Promise(resolve => listener.server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { await listener.close(); await rm(logDir,{recursive:true,force:true}); });
  const base = `http://127.0.0.1:${listener.server.address().port}`;
  const send = async (route, headers, method = 'GET', body) =>
    (await probeRequest(base + route, { method, body, headers: { Host:'cdn.rktad.com', 'CF-IPCountry':'US', ...headers } })).status;
  for (const token of AI_AGENT_SIGNATURES) assert.equal(await send('/sync/resolve', { 'User-Agent': `${token}/1.0` }), 200, token);
  // Agents in a headless Chrome with a page-style Accept are still admitted.
  const headless = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/154.0.0.0 Safari/537.36 Claude-User/1.0';
  assert.equal(await send('/sync/resolve', { 'User-Agent': headless, Accept: 'text/html', 'sec-ch-ua': '"HeadlessChrome";v="154"' }), 200);
  assert.notEqual(await send('/id', { 'User-Agent': 'ChatGPT-User/1.0' }, 'POST', '{}'), 403);
  // The name alone does not bypass a listed network or the reload limit.
  assert.equal(await send('/sync/resolve', { 'User-Agent': 'Claude-User/1.0', 'CF-Connecting-IP': '222.141.5.9' }), 403);
  const loop = { 'User-Agent': 'Claude-User/1.0', 'CF-Connecting-IP': '198.51.100.8', Referer: 'https://shop.example/' };
  for (let i = 0; i < 3; i++) assert.equal(await send('/sync/resolve', loop), 200);
  assert.equal(await send('/sync/resolve', loop), 403);
});
