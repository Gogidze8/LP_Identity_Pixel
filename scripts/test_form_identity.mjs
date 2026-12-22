// Executed on stdin by test_form_identity.py in a disposable, offline network
// namespace. It has only the worker image, synthetic data and tmpfs directories.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { runForms } from './src/form-resolver.mjs';
import { FORM_WINDOW_SQL, FORM_CLOCK_SQL, RETURN_CLOCK_SQL, RETURN_WINDOW_SQL } from './scripts/identity_health.mjs';
import { formStore } from './src/form-identity-store.mjs';
import { digest, VISIT_MS } from './src/form-identity.mjs';
import { sourceResultId } from './src/identity-enrich-core.mjs';
import { publicationTime } from './src/identity-change-feed.mjs';
import { hostQuery, readConfig } from './src/identity-enrich.mjs';

assert.equal(process.env.ISOLATED_FORM_TEST, '1');
const url = 'http://127.0.0.1:8123/';
const config = readConfig({ IDENTITY_SOURCE_CH_URL: url, IDENTITY_HOST_CH_URL: url });
const store = formStore(config);
const sql = (statement, input, user = 'default') => hostQuery(statement, { ...config, hostUser: user }, input);
const insert = (table, rows) => sql('INSERT INTO ' + table + ' FORMAT JSONEachRow', rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const select = async (statement, user) => (await sql(statement + ' FORMAT JSONEachRow', '', user))
  .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const read = statement => select(statement, 'identity_reader');
const rowFor = (rows, key) => rows.find(row => row.pppid === key.pppid);
const active = async () => select('SELECT action,pppid,submitted,preferred_source_result_id,canonical_sha256,profile_pid_all,'
  + 'toJSONString(payload) AS data,source_result_id,result_version FROM pixel.identity_form_results_v1 FINAL');
const commits = () => read("SELECT version FROM pixel.identity_form_change_commits_v1 FINAL WHERE source='ip_form'");
const visible = async () => {
  const [cap] = await read("SELECT committed_emitted_at AS t,committed_source_result_id AS id FROM pixel.identity_form_change_commits_v1 FINAL WHERE source='ip_form'");
  return read("SELECT source,source_result_id,pppid,action,result_version FROM pixel.identity_form_changes_v1 FINAL"
    + " WHERE source='ip_form' AND (emitted_at,source_result_id) <= (toDateTime64('" + cap.t + "',6,'UTC'),'" + cap.id + "')"
    + " ORDER BY source,emitted_at,source_result_id");
};
const inbox = '/var/lib/identity-forms', stateDir = '/app/state';
const pixel = randomUUID(), start = Date.parse('2026-03-01T10:00:00Z');
const agent = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/145.0.0.0 Safari/537.36';
const web = 'https://shop.example.org/';
const stamp = ms => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
const profile = 'd'.repeat(32);
const address = 'visitor@example.org', second = 'someone@example.org', corrected = 'corrected@example.org';
const make = () => ({ source_pixel_id: pixel, pppid: randomUUID(), run: randomUUID(), browser: randomUUID() });
const [winner, repeatedLoader, unknown, conflict, mismatch, blocked, orphan, bot, negative, waiting, typedWinner, duplicate] =
  Array.from({ length: 12 }, make);
const token = key => Buffer.from(JSON.stringify({ pppid: key.pppid })).toString('base64url');
function loader(key, change = {}) {
  return {
    request_id: randomUUID(), timestamp: stamp(start), host: 'cdn.rktad.com', method: 'GET', user_agent: agent,
    url: '/sync/resolve?i=' + pixel + '&u=' + token(key), response_mode: 'pixel', response_status: 200,
    referer: web, headers: '{}', ...change,
  };
}
function post(key, tag, value) {
  const raw = { tag, i: pixel, u: token(key), run: key.run, b: key.browser, url: web, data: { sha256: digest(value) } };
  return loader(key, { method: 'POST', url: '/id', timestamp: stamp(start + 300),
    body_data: Buffer.from(JSON.stringify(raw)).toString('base64') });
}
let version = BigInt(start) * 1000n;
function result(key, value, status = 'success') {
  const id = sourceResultId({ source: 'rktad', sourcePixelId: pixel, pppid: key.pppid,
    inputHashType: 'sha256', inputHash: digest(value) });
  const time = publicationTime(++version);
  return { source: 'rktad', source_result_id: id, source_pixel_id: pixel, pppid: key.pppid, input_hash_type: 'sha256',
    input_hash: digest(value), canonical_sha256: status === 'success' ? digest(value) : null, status,
    observed_at: stamp(start + 300), loader_observed_at: stamp(start), updated_at: time, emitted_at: time,
    payload: {}, result_version: String(version) };
}
function form(key, email, submitted = false, offset = 1000) {
  const prefix = pixel + '\0' + key.pppid + '\0';
  return { source_pixel_id: pixel, pppid: key.pppid, request_id: randomUUID(), page_host: 'shop.example.org',
    agent_key: digest(prefix + agent), run_key: digest(prefix + 'form-run'), submitted, email, observed_ms: start + offset };
}
async function offer(rows) {
  const body = JSON.stringify({ version: 1, rows }) + '\n';
  await writeFile(inbox + '/' + digest(body) + '.json', body, { mode: 0o600 });
}
const watermark = through_ms => writeFile(inbox + '/through.json', JSON.stringify({ version: 1, through_ms }), { mode: 0o600 });
const now = start + 2 * VISIT_MS;
const run = (options = {}) => runForms({ inbox, stateDir, store, completedMs: now,
  revision: digest('first'), now: () => now, ...options });
const table = 'default.elixir_profile_serving_normalized_hash_build_20260502';
const addProfile = email => sql("INSERT INTO " + table + " (hem,hem_hash,profile_pid_all,email,is_best_profile_for_hem,first_name)"
  + " SELECT lower(hex(SHA256('" + email + "'))) AS hash,cityHash64(hash),'" + profile + "','" + email + "',1,'Fixture'");
const advance = row => insert('pixel.identity_change_commits_v1', [{ source: 'rktad', committed_emitted_at: row.emitted_at,
  committed_source_result_id: row.source_result_id, version: row.result_version }]);
async function change(row, commit = true) {
  await insert('pixel.identity_results_v1', [row]);
  const { updated_at, input_hash_type, input_hash, ...feed } = row;
  await insert('pixel.identity_changes_v1', [feed]);
  if (commit) await advance(row);
}
const selected = result(winner, address);
const competing = make();
await insert('pixel_identity.raw_requests', [
  ...[winner, repeatedLoader, unknown, conflict, mismatch, negative, waiting, typedWinner].map(key => loader(key)),
  loader(competing), post(competing, 'td', second), post(competing, 'li', corrected),
  loader(duplicate, { host: 'fortnum.leadpipe.com' }),
  loader(repeatedLoader, { host: 'fortnum.leadpipe.com', timestamp: stamp(start + 10) }),
  loader(blocked, { response_mode: 'pixel_geo_disabled' }), loader(bot, { user_agent: 'GPTBot' }),
  post(winner, 'li', second), post(winner, 'fxf', address), post(mismatch, 'td', second), post(negative, 'td', second),
  post(waiting, 'li', second), post(typedWinner, 'td', address), post(typedWinner, 'fxf', second),
]);
await insert('pixel.identity_results_v1', [
  { ...result(competing, second), profile_pid_all: profile }, result(competing, corrected),
  selected, result(winner, second), result(mismatch, second), result(negative, second, 'not_found'),
  result(typedWinner, address), result(typedWinner, second),
]);
await advance(result(make(), 'seed@example.org'));
await addProfile(address);
const first = [
  form(winner, second), form(repeatedLoader, address), form(unknown, corrected, true), form(conflict, address),
  form(competing, address, true), form(mismatch, address), form(blocked, address, true), form(orphan, address), form(bot, address),
  form(negative, corrected), form(waiting, corrected, true), form(typedWinner, address), form(duplicate, address),
];
await offer(first);
await watermark(start + 10000);
assert.equal((await run()).published, 0);
assert.equal((await visible()).length, 0);
assert.equal((await select('SELECT request_id FROM pixel.identity_form_observations_v1')).length, 0);
assert.ok((await readdir(inbox)).some(name => name.endsWith('.pending')));
await offer([form(winner, address, true, 180000), form(conflict, second, false, 45000)]);
await watermark(now);
assert.equal((await run({ completedMs: start + 10000 })).published, 0);
const interrupted = { ...store, query: async (query, body) => {
  const response = await store.query(query, body);
  if (query.startsWith('INSERT INTO pixel.identity_form_changes_v1 ')) throw new Error('injected lost acknowledgement');
  return response;
} };
await assert.rejects(run({ store: interrupted, completedMs: start + VISIT_MS + 2000 }), /injected lost acknowledgement/);
const stored = await select('SELECT pppid FROM pixel.identity_form_observations_v1 FINAL');
for (const item of [blocked, bot, orphan, repeatedLoader]) assert.equal(rowFor(stored, item), undefined);
assert.equal(stored.filter(row => row.pppid === winner.pppid).length, 2);
assert.equal(String((await commits())[0].version), '0');
assert.equal((await visible()).length, 0);
assert.equal((await readdir(stateDir + '/form-change-outbox')).length, 1);
await run();
assert.deepEqual(await readdir(inbox), ['through.json']);
const initial = await active();
assert.equal(initial.length, 7);
const direct = rowFor(initial, competing);
assert.equal(direct.action, 'identify');
assert.equal(direct.profile_pid_all, profile);
assert.equal(direct.preferred_source_result_id, null);
assert.equal(direct.canonical_sha256, digest(address));
assert.equal(JSON.parse(direct.data).email, address);
assert.equal(JSON.parse(direct.data).form_override, true);
assert.equal(JSON.parse(direct.data).first_name, 'Fixture');
const standalone = rowFor(initial, mismatch);
assert.equal(standalone.profile_pid_all, null);
assert.equal(standalone.submitted, false);
assert.equal(JSON.parse(standalone.data).email, address);
assert.equal(JSON.parse(standalone.data).form_override, true);
assert.equal(JSON.parse(standalone.data).first_name, undefined);
console.log('PASS submitted competing override and typed standalone override after publication retry');
assert.equal(rowFor(initial, winner).preferred_source_result_id, selected.source_result_id);
assert.equal(rowFor(initial, winner).action, 'prefer');
assert.equal(rowFor(initial, winner).submitted, true);
assert.deepEqual(JSON.parse(rowFor(initial, winner).data), {});
assert.equal(rowFor(initial, typedWinner).action, 'prefer');
assert.equal(rowFor(initial, typedWinner).submitted, false);
assert.equal(rowFor(initial, duplicate).action, 'identify');
assert.equal(rowFor(initial, duplicate).profile_pid_all, profile);
assert.equal(JSON.parse(rowFor(initial, duplicate).data).first_name, 'Fixture');
assert.equal(rowFor(initial, unknown).profile_pid_all, null);
assert.equal(JSON.parse(rowFor(initial, unknown).data).email, corrected);
assert.equal(rowFor(initial, negative).action, 'identify');
assert.equal((await visible()).length, initial.length);
const monitor = await select(FORM_WINDOW_SQL.replace('now()', "toDateTime('2026-03-01 11:00:00','UTC')"), 'pixel_identity_resolver');
assert.equal(monitor.length, 2);
for (const row of monitor) {
  assert.equal(Number(row.competing), 3);
  assert.equal(Number(row.preferred), 2);
  assert.equal(Number(row.preferred_typed), 1);
  assert.equal(Number(row.form_only), 3);
  assert.equal(Number(row.form_only_typed), 2);
  assert.equal(Number(row.conflicts), 1);
  assert.equal(Number(row.mismatches), 0);
  assert.equal(Number(row.overrides), 2);
  assert.equal(Number(row.overrides_typed), 1);
  assert.equal(Number(row.overrides_competing), 1);
}
const [clocks] = await select(FORM_CLOCK_SQL, 'pixel_identity_resolver');
assert.equal(clocks.results, clocks.committed);
assert.equal(clocks.feed, clocks.committed);
console.log('PASS private 24h and 7d form monitor counters and committed publication clocks');
const fullPage = Array.from({ length: 9999 }, () => ({ source_pixel_id: pixel, pppid: randomUUID() }));
fullPage.push({ source_pixel_id: pixel, pppid: unknown.pppid });
const lookup = await store.observations(fullPage);
assert.equal(lookup.length, 1);
assert.equal(lookup[0].pppid, unknown.pppid);
console.log('PASS 10,000 provider page lookups with the sole hit in the last chunk');
await offer(first);
assert.equal((await run()).published, 0);
assert.equal((await visible()).length, initial.length);
console.log('PASS delivery, crash recovery, exact winners, typed/email-only leads, ambiguous, missing, blocked and duplicate cases');

const late = result(unknown, second);
await insert('pixel_identity.raw_requests', [post(unknown, 'li', second)]);
await change(late, false);
assert.equal((await run()).published, 0);
await advance(late);
assert.equal((await run()).published, 1);
const overridden = rowFor(await active(), unknown);
assert.equal(overridden.action, 'identify');
assert.equal(overridden.canonical_sha256, digest(corrected));
assert.equal(JSON.parse(overridden.data).form_override, true);
assert.equal(overridden.source_result_id, rowFor(initial, unknown).source_result_id);
assert.ok(BigInt(overridden.result_version) > BigInt(rowFor(initial, unknown).result_version));
await insert('pixel_identity.raw_requests', [post(unknown, 'td', corrected)]);
const replacement = result(unknown, corrected);
await change(replacement);
assert.equal((await run()).published, 1);
assert.equal(rowFor(await active(), unknown).preferred_source_result_id, replacement.source_result_id);
await change(result(waiting, second, 'not_found'));
assert.equal((await run()).published, 1);
assert.equal(rowFor(await active(), waiting).action, 'identify');
console.log('PASS provider commit boundary, pending provider, late results, retraction, replacement and stable visit IDs');

await addProfile(corrected);
const refresh = { revision: digest('updated') };
assert.equal((await run(refresh)).published, 2);
assert.equal(rowFor(await active(), negative).profile_pid_all, profile);
assert.equal((await run(refresh)).published, 0);
await offer([form(duplicate, second, false, 2000)]);
assert.equal((await run(refresh)).published, 1);
assert.equal(rowFor(await active(), duplicate).action, 'clear');
assert.equal((await visible()).length, 13);
assert.equal(Number((await select("SELECT count() AS n FROM pixel.identity_results_v1 FINAL WHERE source='rktad'"))[0].n), 11);
await assert.rejects(read('SELECT * FROM pixel.identity_form_observations_v1 LIMIT 1'), /ACCESS_DENIED|Not enough privileges/);
await assert.rejects(read('SELECT * FROM pixel.identity_form_evaluations_v1 LIMIT 1'), /ACCESS_DENIED|Not enough privileges/);
await assert.rejects(read('SELECT * FROM pixel.identity_form_results_v1 LIMIT 1'), /ACCESS_DENIED|Not enough privileges/);
assert.ok((await readFile(stateDir + '/form-provider-cursor.json', 'utf8')).indexOf('@') < 0);
console.log('PASS graph re-enrichment, conflict withdrawal, unchanged provider rows, API feed-only grants and private cursor');

const adapter = query => select(query, 'intent_api_ro');
const [cap] = await adapter("SELECT committed_emitted_at AS t,committed_source_result_id AS id"
  + " FROM fixture_host.identity_form_change_commits_v1 FINAL WHERE source='ip_form'");
let cursor = { t: '1970-01-01 00:00:00.000000', id: '' };
const feed = [];
for (;;) {
  const rows = await adapter("SELECT toString(emitted_at) AS t,source_result_id AS id,toString(result_version) AS v,"
    + " source_pixel_id,pppid,action,canonical_sha256,preferred_source_result_id,profile_pid_all,submitted,"
    + " toJSONString(payload) AS payload_json FROM fixture_host.identity_form_changes_v1 FINAL"
    + " WHERE source='ip_form' AND (emitted_at,source_result_id) > (toDateTime64('" + cursor.t + "',6,'UTC'),'" + cursor.id + "')"
    + " AND (emitted_at,source_result_id) <= (toDateTime64('" + cap.t + "',6,'UTC'),'" + cap.id + "')"
    + " ORDER BY source,emitted_at,source_result_id LIMIT 2");
  if (!rows.length) break;
  feed.push(...rows);
  assert.ok(feed.length <= 13);
  cursor = rows.at(-1);
}
assert.equal(feed.length, 13);
assert.deepEqual(feed.map(row => row.v), (await visible()).map(row => String(row.result_version)));
assert.equal(cursor.id, cap.id);
assert.equal(cursor.t, cap.t);
assert.equal(JSON.parse(rowFor(feed, unknown).payload_json).email, corrected);
assert.equal(rowFor(feed, winner).preferred_source_result_id, selected.source_result_id);
assert.equal(JSON.parse(rowFor(feed, competing).payload_json).form_override, true);
await assert.rejects(adapter('SELECT * FROM pixel.identity_form_observations_v1 LIMIT 1'), /ACCESS_DENIED|Not enough privileges/);
console.log('PASS host adapter reads seven bounded pages without gaps, duplicates or access to private form data');

// A timestamp-only range would either lose the unconsumed tied IDs or replay
// the whole timestamp. Exercise the exact pair at both boundaries.
const { updated_at: unusedAt, input_hash_type: unusedType, input_hash: unusedHash, ...tie } = result(make(), address);
const tiedIds = ['1','2','3','4'].map(x => x.repeat(64));
await insert('pixel.identity_changes_v1', tiedIds.map(source_result_id => ({ ...tie, source_result_id })));
const atTie = id => ({ micros: tie.result_version, id });
const hits = await store.providerChanges(atTie(tiedIds[0]), atTie(tiedIds[2]));
assert.deepEqual(hits.map(r => r.id), tiedIds.slice(1, 3));
assert.equal((await store.providerChanges(atTie(tiedIds[2]), atTie(tiedIds[2]))).length, 0);
console.log('PASS provider scan time bounds retain exclusive start and inclusive cap at tied microseconds');

import { runReturns } from './src/form-returns.mjs';
import { returnStore } from './src/form-return-store.mjs';

const rdb=returnStore(store);
const returnRun=(custom={})=>runReturns({store:rdb,stateDir,startMs:start,endMs:start+1200000,now:()=>now,...custom});
const returnRows=()=>select("SELECT * FROM pixel.identity_form_return_results_v1 FINAL WHERE action='assign'");
const laterKey=(origin=winner)=>({...make(),browser:origin.browser});
const earlier=laterKey(), firstReturn=laterKey(), nextReturn=laterKey(), switched=laterKey(), laterReturn=laterKey();
const separate=make(), otherSite=laterKey(), blockedReturn=laterKey(), badId={...make(),browser:'placeholder'};
const overrideReturn=laterKey(mismatch), laterTyped=laterKey(typedWinner), retracted=laterKey();
const activeVisit=(key, offset, status='pixel', site=web, candidate=null)=>{
  const raw={ tag:candidate?'td':'h',i:pixel,u:token(key),run:key.run,b:key.browser,url:site,
    data:candidate?{sha256:digest(candidate)}:{leg:'px',st:'start'} };
  return [loader(key,{timestamp:stamp(start+offset),referer:site,response_mode:status}),
    loader(key,{timestamp:stamp(start+offset+100),referer:site,method:'POST',url:'/id',body_data:Buffer.from(JSON.stringify(raw)).toString('base64')})];
};
await insert('pixel_identity.raw_requests',[
  ...activeVisit(earlier,30000),...activeVisit(firstReturn,240000,'pixel',web,second),
  ...activeVisit(nextReturn,420000),...activeVisit(switched,540000,'pixel',web,address),
  ...activeVisit(laterReturn,720000),...activeVisit(separate,300000),
  ...activeVisit(otherSite,360000,'pixel','https://other.example.org/'),
  ...activeVisit(blockedReturn,480000,'pixel_geo_disabled'),...activeVisit(badId,500000),
  ...activeVisit(overrideReturn,520000),...activeVisit(laterTyped,620000),...activeVisit(retracted,810000),
]);
await insert('pixel.identity_results_v1',[result(switched,address),result(firstReturn,second)]);
const lost={...rdb,query:async(q,body)=>{
  const result=await rdb.query(q,body);
  if(q.startsWith('INSERT INTO pixel.identity_form_return_changes_v1 ')) throw new Error('injected return feed lost ack');
  return result;
}};
await assert.rejects(returnRun({store:lost}),/injected return/);
assert.equal((await rdb.progress()).covered_ms,start);
assert.equal(String((await select("SELECT version FROM pixel.identity_form_return_change_commits_v1 FINAL"))[0].version),'0');
const preview=await returnRun({endMs:start,previewMs:start+1200000});
assert.equal(preview.covered_ms,start);
assert.equal(preview.preview_ms,start+1200000);
assert.equal(preview.published,0);
assert.equal((await rdb.progress()).covered_ms,start);
const restarted=await returnRun();
assert.equal(restarted.covered_ms,start+1200000);
assert.equal(restarted.published,0);
const visits=await returnRows();
for(const k of [firstReturn,nextReturn,switched,laterReturn,laterTyped,retracted,overrideReturn]){
  assert.equal(rowFor(visits,k)?.payload.email,address);
}
for(const k of [winner,typedWinner,earlier,separate,blockedReturn,badId,otherSite]){
  assert.equal(rowFor(visits,k),undefined);
}
assert.equal(rowFor(visits,laterTyped).submitted,false);
assert.equal((await returnRun()).published,0);
console.log('PASS return history, submitted and typed seeds, provider disagreement, recovery, time ordering and blocked or unrelated browsers');

// A form that arrives late takes effect on its page and all later visits.
// A new direct form decision supersedes any older return assignment on that page.
await offer([form(switched,corrected,true,541000)]);
const changed=await run(refresh);
assert.equal(changed.published_override,1);
assert.equal(rowFor(await active(),switched).canonical_sha256,digest(corrected));
await insert('pixel_identity.raw_requests',[loader(retracted,{timestamp:stamp(start+810001)})]);
const revised=await returnRun();
assert.equal(revised.cleared,2);
const revisedRows=await returnRows();
for(const k of [firstReturn,nextReturn])assert.equal(rowFor(revisedRows,k).payload.email,address);
assert.equal(rowFor(revisedRows,switched),undefined);
assert.equal(rowFor(revisedRows,laterReturn).payload.email,corrected);
assert.equal(rowFor(revisedRows,retracted),undefined);
assert.equal((await returnRun()).published,0);
const returned=await adapter("SELECT action,canonical_sha256,toJSONString(payload) AS body,anchor_source_result_id FROM fixture_host.identity_form_return_changes_v1 FINAL WHERE source='ip_form_return'");
assert.equal(returned.length,10);
assert.equal(returned.filter(r=>r.action==='clear').length,2);
assert.ok(returned.filter(r=>r.action==='clear').every(r=>!r.canonical_sha256&&!r.anchor_source_result_id&&r.body==='{}'));
assert.ok(returned.every(r=>!r.body.includes(winner.browser)));
await assert.rejects(read('SELECT * FROM pixel.identity_form_browser_rules_v1 LIMIT 1'), /ACCESS_DENIED|Not enough privileges/);
await assert.rejects(read('SELECT * FROM pixel.identity_form_return_progress_v1 LIMIT 1'), /ACCESS_DENIED|Not enough privileges/);
assert.equal((await adapter("SELECT count() AS n FROM fixture_host.identity_form_return_change_commits_v1 FINAL WHERE source='ip_form_return'")).length,1);
console.log('PASS a different form alone switches later assignments, retracts bad proof, keeps earlier visits intact and protects browser keys');
const [rc]=await store.select(RETURN_CLOCK_SQL);
assert.equal(rc.results,rc.committed);
assert.equal(rc.feed,rc.committed);
const rw=await store.select(RETURN_WINDOW_SQL.replace('now()', "toDateTime('2026-03-01 12:00:00','UTC')"));
assert.deepEqual(rw.map(row=>Number(row.assigned)),[5,5]);
assert.deepEqual(rw.map(row=>Number(row.withdrawn)),[2,2]);
console.log('PASS private return clocks and 24h / 7d counts');
