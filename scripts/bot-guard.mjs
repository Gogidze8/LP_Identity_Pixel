import { readFile, mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { atomicObservation, atomicState } from '../src/identity-checkpoint.mjs';
import { BOT_POLICY_VERSION, BOT_SIGNATURES, BOT_EXACT_USER_AGENTS, AI_AGENT_SIGNATURES, humanEventSQL } from '../src/bot-policy.mjs';
import { BLOCKED_NETWORKS } from '../src/bot-networks.mjs';
// One address inside each listed network, with an ordinary browser agent.
export const NETWORK_PROBES = BLOCKED_NETWORKS.map(n => n.cidrs[0].split('/')[0].replace(/::$/, '::1').replace(/\.0$/, '.1'));
// One request per request-shape rule (src/bot-networks.mjs HEADER_RULES), from no listed network.
export const HEADER_PROBES = Object.freeze([
  { label: 'script-scraper', headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'sec-ch-ua': '"Chromium";v="154"',
    Referer: 'https://probe.invalid/' } },
  { label: 'renderer-139', headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.7258.139 Safari/537.36' } },
  { label: 'chromium-148', headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
    'sec-fetch-dest': 'script', 'sec-ch-ua': '"Not/A)Brand";v="99", "Chromium";v="148"',
    'accept-language': 'en-US,en;q=0.9', 'sec-fetch-storage-access': 'none' } },
  { label: 'hintless-123', headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    'sec-fetch-dest': 'script' } },
  { label: 'iqor-156', headers: {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.47 Safari/537.36',
    'sec-fetch-dest': 'script', 'sec-ch-ua': '"Not:A-Brand";v="8", "Chromium";v="156"', Referer: 'https://www.iqor.com/' } },
]);

// Declared AI agents are admitted by capture, so they are not blocking probes.
export const BLOCKED_SIGNATURES = BOT_SIGNATURES.filter(token => !AI_AGENT_SIGNATURES.includes(token));
const DIRECTORY = process.env.BOT_GUARD_STATE_DIR || '/app/bot-state';
const HOSTS = ['cdn.rktad.com', 'fortnum.leadpipe.com'];
const PERIOD = 3600000;
// Node fetch rewrites Host; use HTTP directly to exercise the real host boundary.
export function probeRequest(url, { headers, method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, timeout: 5000 }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 131072) response.destroy(new Error('Oversized probe response'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        const data = Buffer.concat(chunks);
        resolve({ status: response.statusCode, text: async () => data.toString('utf8'), arrayBuffer: async () => data });
      });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('Bot probe timeout')));
    request.end(body);
  });
}
export async function verifyEnforcement(fetchImpl = probeRequest, url = 'http://capture:8876') {
  let blocked = 0;
  for (const host of HOSTS) {
    for (const userAgent of [...BLOCKED_SIGNATURES.map(token => `${token}/1.0`), ...BOT_EXACT_USER_AGENTS]) {
      const response = await fetchImpl(`${url}/sync/resolve`, {
        headers: { Host: host, 'User-Agent': userAgent, 'CF-IPCountry': 'US' },
        signal: AbortSignal.timeout(5000), redirect: 'manual',
      });
      await response.arrayBuffer();
      if (response.status !== 403) throw new Error('Known crawler enforcement probe failed');
      blocked++;
    }
    for (const ip of NETWORK_PROBES) {
      const response = await fetchImpl(`${url}/sync/resolve`, {
        headers: { Host: host, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
          'CF-IPCountry': 'US', 'CF-Connecting-IP': ip },
        signal: AbortSignal.timeout(5000), redirect: 'manual',
      });
      await response.arrayBuffer();
      if (response.status !== 403) throw new Error('Blocked network enforcement probe failed');
      blocked++;
    }
    for (const probe of HEADER_PROBES) {
      const response = await fetchImpl(`${url}/sync/resolve`, {
        headers: { Host: host, 'CF-IPCountry': 'US', ...probe.headers },
        signal: AbortSignal.timeout(5000), redirect: 'manual',
      });
      await response.arrayBuffer();
      if (response.status !== 403) throw new Error('Request-shape enforcement probe failed');
      blocked++;
    }
    // One admitted agent per host, marked as ours so it can be left out of agent counts.
    for (const userAgent of ['Mozilla/5.0 IdentityGuardProbe/1.0', 'Claude-User/1.0 IdentityGuardProbe/1.0']) {
      const response = await fetchImpl(`${url}/sync/resolve`, {
        headers: { Host: host, 'User-Agent': userAgent, 'CF-IPCountry': 'US' },
        signal: AbortSignal.timeout(5000), redirect: 'manual',
      });
      const body = await response.text();
      if (response.status !== 200 || !body.includes("pxv:'1.0.7'")) throw new Error('Allowed visitor control failed');
    }
  }
  return { blocked_probes: blocked, browser_controls: HOSTS.length, agent_controls: HOSTS.length };
}
async function source(sql) {
  const response = await fetch(process.env.CH_HTTP_URL, { method: 'POST',
    headers: { 'X-ClickHouse-User': process.env.CH_USER, 'X-ClickHouse-Key': process.env.CH_PASSWORD },
    body: sql + ' SETTINGS max_threads=1,max_execution_time=30,max_memory_usage=1073741824,max_result_rows=100,result_overflow_mode=\'throw\' FORMAT JSONEachRow',
    signal: AbortSignal.timeout(35000) });
  if (!response.ok) throw new Error('Bot audit database read failed');
  const text = await response.text();
  return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : [];
}
export async function audit({ verify = verifyEnforcement, read = source, now = Date.now() } = {}) {
  const enforcement = await verify();
  // The generic expression only queues candidates. It never adds a block or IP.
  // Widened 2026-12-09: automation often names itself without bot/crawler/spider.
  const candidates = await read(`SELECT substring(user_agent,1,384) user_agent,
    uniqExact(request_id) requests,uniqExactIf(request_id,method='POST') posts
    FROM pixel_identity.raw_requests WHERE timestamp>=now()-INTERVAL 1 HOUR
    AND host IN ('cdn.rktad.com','fortnum.leadpipe.com')
    AND splitByChar('?',url)[1] IN ('/sync/resolve','/id','/id/')
    AND match(lower(user_agent),'bot|crawl|spider|headless|scan|audit|research|check|monitor|preview|validator|fetch|scrap|lighthouse|agent|python|curl|java|ruby|http|test|^.{0,11}$') AND ${humanEventSQL()}
    GROUP BY user_agent ORDER BY requests DESC LIMIT 50`);
  return { checked_at: new Date(now).toISOString(), policy_version: BOT_POLICY_VERSION,
    signatures: [...BLOCKED_SIGNATURES], admitted_ai_agents: [...AI_AGENT_SIGNATURES], exact_user_agents: [...BOT_EXACT_USER_AGENTS], enforcement, candidates_for_review: candidates,
    mode: 'continuous blocking; hourly verification; no automatic heuristic or IP blocking' };
}
export async function main(mode = process.argv[2] || 'daemon') {
  const file = path.join(DIRECTORY, 'health.json');
  if (mode === 'health') {
    try {
      const s = JSON.parse(await readFile(file, 'utf8'));
      process.exitCode = !s.failed && Date.now()-Date.parse(s.heartbeat)<90000
        && Date.now()-Date.parse(s.last_success)<75*60000 ? 0 : 1;
    } catch { process.exitCode = 1; }
    return;
  }
  await mkdir(DIRECTORY, { recursive: true, mode: 0o700 });
  const state = { started_at: new Date().toISOString() };
  let writes = Promise.resolve();
  const persist = (write = atomicState) => {
    const snapshot = { ...state, heartbeat: new Date().toISOString() };
    writes = writes.then(() => write(file, snapshot));
    return writes;
  };
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => controller.abort());
  // Only the periodic heartbeat is disposable. Keep audit outcomes and reports
  // durable, and use the same queue so an old heartbeat cannot replace a failure.
  const heartbeat = setInterval(() => persist(atomicObservation).catch(() => controller.abort()), 15000);
  try {
    do {
      const started = Date.now();
      try {
        const result = await audit();
        await atomicState(path.join(DIRECTORY, 'latest.json'), result);
        await atomicState(path.join(DIRECTORY, `${result.checked_at.slice(0,13).replace(':','-')}.json`), result);
        Object.assign(state, { failed: false, last_success: result.checked_at, error_type: null });
        console.log(JSON.stringify({ event: 'bot_policy_verified', at: result.checked_at,
          policy_version: result.policy_version, blocked_probes: result.enforcement.blocked_probes,
          candidates_for_review: result.candidates_for_review.length }));
      } catch (error) {
        Object.assign(state, { failed: true, error_type: error.name });
        console.error(JSON.stringify({ event: 'bot_policy_verification_failed', error_type: error.name }));
      }
      await persist();
      if (mode === 'once') { process.exitCode = state.failed ? 1 : 0; break; }
      await delay(state.failed ? 300000 : Math.max(1000, PERIOD-(Date.now()-started)), undefined,
        { signal: controller.signal }).catch(() => {});
    } while (!controller.signal.aborted);
  } finally { clearInterval(heartbeat); await writes; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => { console.error('Bot guard stopped'); process.exitCode = 1; });
}
