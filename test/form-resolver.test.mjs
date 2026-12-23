import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { digest, pageKey, VISIT_MS } from '../src/form-identity.mjs';
import { replayThrough, runForms } from '../src/form-resolver.mjs';
import { providerResults } from '../src/form-identity-store.mjs';
import { formSettings } from '../src/form-settings.mjs';

const start = Date.parse('2026-03-01T10:00:00Z');
const now = start + 3 * VISIT_MS;
async function temporary(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'form-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('form replay horizon follows contiguous accepted input and handles rotation, partial tails and long records', async t => {
  const dir = await temporary(t);
  const checkpoint = path.join(dir, 'ingest-checkpoint.json');
  const state = { version: 1, files: {} };
  const save = () => writeFile(checkpoint, JSON.stringify(state));
  const line = ms => JSON.stringify({ timestamp: new Date(ms).toISOString(), value: 'x'.repeat(20000) }) + '\n';
  async function add(name, ms) {
    const file = path.join(dir, name);
    await writeFile(file, line(ms));
    const { dev, ino, size } = await stat(file);
    state.files[file] = { dev, ino, offset: size, pending: [] };
    await save();
    return file;
  }
  const a = await add('requests-01.jsonl', start);
  await appendFile(a, '{"partial":');
  assert.equal(await replayThrough(dir), start);
  const b = await add('requests-02.jsonl', start + 2000);
  assert.equal(await replayThrough(dir), start + 2000);
  await appendFile(b, line(start + 3000));
  await add('requests-03.jsonl', start + 4000);
  assert.equal(await replayThrough(dir), start + 2000);
  state.files[b].pending.push({ start: 0, end: 100 });
  await save();
  await assert.rejects(replayThrough(dir), /unacknowledged/);
  state.files[b].pending = [];
  state.files[b].ino++;
  await save();
  await assert.rejects(replayThrough(dir), /inconsistent/);
});

async function fixture(t) {
  const dir = await temporary(t);
  const inbox = path.join(dir, 'inbox'), stateDir = path.join(dir, 'state');
  await mkdir(inbox, { mode: 0o700 });
  const marker = path.join(inbox, 'through.json');
  const watermark = ms => writeFile(marker, JSON.stringify({ version: 1, through_ms: ms }), { mode: 0o600 });
  await watermark(now);
  const key = { source_pixel_id: randomUUID(), pppid: randomUUID() };
  const base = { ...key, page_host: 'shop.example.org', agent_key: digest('agent') };
  const form = (value, submitted = false, offset = 1000) => ({
    ...base, request_id: randomUUID(), run_key: digest('run'), observed_ms: start + offset, submitted, email: value,
  });
  async function offer(rows) {
    const body = JSON.stringify({ version: 1, rows }) + '\n';
    const file = path.join(inbox, digest(body) + '.json');
    await writeFile(file, body, { mode: 0o600 });
    return file;
  }
  const frontier = { micros: String(start * 1000), id: 'a'.repeat(64) };
  const observations = [], results = [], published = [];
  let version = '0';
  const evaluations = new Map();
  const store = {
    recordEvaluations: async rows => { for (const row of rows) evaluations.set(row.source_result_id, row); },
    query: async (sql, input) => {
      if (sql.startsWith('SELECT version FROM pixel.identity_form_change_commits_v1 ')) return JSON.stringify({ version });
      const rows = input.trim().split('\n').map(line => JSON.parse(line));
      if (sql.startsWith('INSERT INTO pixel.identity_form_results_v1 ')) results.push(...rows);
      else if (sql.startsWith('INSERT INTO pixel.identity_form_changes_v1 ')) published.push(...rows);
      else if (sql.startsWith('INSERT INTO pixel.identity_form_change_commits_v1 ')) version = rows[0].version;
      else assert.fail('Unexpected write target');
      return '';
    },
    providerFrontier: async () => ({ ...frontier }),
    pageSlice: async () => observations.length ? [key] : [],
    observations: async () => observations.slice(),
    ingest: async rows => { observations.push(...rows); },
    events: async () => [{ ...base, active: true, valid: true, human: true, event_kind: 'loader', received_ms: start }],
    providers: async () => [],
    prior: async () => results.slice(-1),
    profiles: async () => ({ primary: new Map(), flat: new Map(), duplicates: new Set() }),
  };
  return {
    inbox, stateDir, marker, form, offer, watermark, store, frontier, observations, published, evaluations,
    run: changes => runForms({ inbox, stateDir, store, completedMs: now, now: () => now, revision: digest('rev'), ...changes }),
  };
}

test('off ignores typed and submitted evidence without stalling acknowledgement or publishing a lead', async t => {
  const f = await fixture(t);
  const typed = f.form('typed@example.org'), submitted = f.form('corrected@example.org', true);
  const settings = formSettings({version:1,changes:[{source_pixel_id:typed.source_pixel_id,at_ms:start,use_form_identity:false}]});
  await f.offer([typed,submitted]);
  const stats = await f.run({settings,fast:true});
  assert.equal(stats.skipped_by_policy,2);
  assert.equal(stats.acknowledged,1);
  assert.equal(f.observations.length,0);
  assert.equal(f.evaluations.size,0);
  assert.equal(f.published.length,0);
  assert.equal((await f.run({settings})).published,0);
});

test('switches are isolated by pixel in the same handoff even when page IDs match',async t=>{
  const f=await fixture(t);
  const off=f.form('off@example.org',true);
  const on={...f.form('on@example.org',true),source_pixel_id:randomUUID()};
  const loaders=await f.store.events();
  f.store.events=async()=>[...loaders,{...loaders[0],source_pixel_id:on.source_pixel_id}];
  const settings=formSettings({version:1,changes:[
    {source_pixel_id:off.source_pixel_id,at_ms:start+500,use_form_identity:false},
  ]});
  await f.offer([off,on]);
  const stats=await f.run({settings});
  assert.equal(stats.skipped_by_policy,1);
  assert.equal(stats.form_disabled_pixels,1);
  assert.deepEqual(f.observations,[on]);
  assert.deepEqual(f.published.map(r=>r.source_pixel_id),[on.source_pixel_id]);
  assert.equal(f.published[0].payload.email,on.email);
});

test('a later submitted address across batches wins on the first publication and remains idempotent', async t => {
  const f = await fixture(t);
  const typed = f.form('typed@example.org'), submitted = f.form('corrected@example.org', true, 280000);
  await f.offer([typed]);
  await f.watermark(start + VISIT_MS);
  assert.equal((await f.run()).published, 0);
  assert.equal(f.observations.length, 0);
  await f.offer([submitted]);
  await f.watermark(start + VISIT_MS + 3000);
  const first = await f.run();
  assert.equal(first.published, 1);
  assert.equal(first.published_identify, 1);
  assert.equal(first.identify_submitted, 1);
  assert.equal(f.evaluations.size, 1);
  assert.deepEqual(Object.keys([...f.evaluations.values()][0]).sort(), ['first_form_at','outcome','provider_people','source_result_id','submitted']);
  assert.equal(first.acknowledged, 1);
  assert.equal(f.published[0].payload.email, submitted.email);
  assert.equal(f.published[0].submitted, true);
  await f.watermark(now);
  assert.equal((await f.run()).published, 0);
  await f.offer([typed, submitted]);
  assert.equal((await f.run()).published, 0);
  assert.equal(f.observations.length, 2);
  assert.deepEqual(await readdir(f.inbox), ['through.json']);
});

test('missing upstream acknowledgement cannot consume a batch, and partial intake can resume', async t => {
  const f = await fixture(t);
  await f.offer([f.form('typed@example.org')]);
  const ingest = f.store.ingest;
  f.store.ingest = async rows => { await ingest(rows); throw new Error('injected observation failure'); };
  await assert.rejects(f.run(), /injected/);
  assert.equal(f.observations.length, 1);
  assert.equal(f.published.length, 0);
  assert.ok((await readdir(f.inbox)).some(name => name.endsWith('.pending')));
  f.store.ingest = ingest;
  const providers = f.store.providers;
  f.store.providers = async () => { throw new Error('provider read failed'); };
  await assert.rejects(f.run(), /provider read/);
  assert.equal(f.published.length, 0);
  f.store.providers = providers;
  assert.equal((await f.run()).published, 1);
  assert.equal(f.observations.length, 1);
  assert.equal(JSON.stringify(f.published).includes('agent_key'), false);
  assert.equal((await readFile(path.join(f.stateDir, 'form-provider-cursor.json'), 'utf8')).includes('@'), false);
});

test('a new conflicting address withdraws only the original page, without contact details', async t => {
  const f = await fixture(t);
  await f.offer([f.form('first@example.org')]);
  await f.run();
  await f.offer([f.form('second@example.org')]);
  await f.run();
  assert.deepEqual(f.published.map(row => row.action), ['identify', 'clear']);
  const [first, second] = f.published;
  assert.equal(pageKey(first), pageKey(second));
  assert.equal(first.source_result_id, second.source_result_id);
  assert.equal(second.canonical_sha256, null);
  assert.deepEqual(second.payload, {});
  assert.ok(BigInt(second.result_version) > BigInt(first.result_version));
});

test('out-of-order or missing provider cursor never skips changes on an existing dataset', async t => {
  const f = await fixture(t);
  await f.offer([f.form('visitor@example.org')]);
  await f.run();
  const file = path.join(f.stateDir, 'form-provider-cursor.json');
  const before = await readFile(file, 'utf8');
  f.frontier.micros = String(start * 1000 + 1);
  f.store.providerChanges = async () => [];
  await assert.rejects(f.run(), /Missing provider/);
  assert.equal(await readFile(file, 'utf8'), before);
  f.frontier.micros = String(start * 1000 - 1);
  await assert.rejects(f.run(), /Inconsistent form cursor/);
  await rm(file);
  await assert.rejects(f.run(), /Missing form cursor/);
});

test('corruption, stale checksums, symlinks, extra personal fields and insecure directories fail closed', async t => {
  const f = await fixture(t);
  const file = await f.offer([f.form('visitor@example.org')]);
  await appendFile(file, '\n');
  await assert.rejects(f.run(), /Damaged/);
  await rm(file);
  await symlink(f.marker, file);
  await assert.rejects(f.run(), { code: 'ELOOP' });
  await rm(file);
  await f.offer([{ ...f.form('visitor@example.org'), ip: '192.0.2.1' }]);
  await assert.rejects(f.run(), /Invalid private/);
  await chmod(f.inbox, 0o755);
  await assert.rejects(f.run(), /Invalid form scheduler/);
  assert.equal(f.observations.length, 0);
  assert.equal(f.published.length, 0);
});

test('stale or foreign page lookup cannot act as an empty provider set', async () => {
  const key = { source_pixel_id: randomUUID(), pppid: randomUUID() };
  for (const result of [[], [{ ...key, pppid: randomUUID() }]]) {
    await assert.rejects(providerResults([key], async sql => sql.startsWith('SELECT DISTINCT')
      ? [{ source_result_id: digest('lookup') }] : result), /Incomplete or inconsistent/);
  }
});

async function manyPages(f, batches, size) {
  const keys = [];
  let commits = 0;
  const query = f.store.query;
  f.store.query = async (sql, input) => {
    const value = await query(sql, input);
    if (sql.startsWith('INSERT INTO pixel.identity_form_change_commits_v1 ')) commits++;
    return value;
  };
  f.store.events = async pages => {
    assert.ok(pages.length <= 200);
    return pages.map(key => ({ ...key, page_host: 'shop.example.org', agent_key: digest('agent'),
      active: true, valid: true, human: true, event_kind: 'loader', received_ms: start }));
  };
  f.store.prior = async () => f.published.slice();
  for (let b = 0; b < batches; b++) {
    const rows = [];
    for (let i = 0; i < size; i++) {
      const row = { ...f.form('case' + (b * size + i) + '@example.org', Boolean(i % 2), 1000 + b), pppid: randomUUID() };
      keys.push(row);
      rows.push(row);
    }
    await f.offer(rows);
  }
  return { keys, commits: () => commits };
}

test('grouped intake preserves every decision with bounded lookups and one outbox commit per thousand pages', async t => {
  const f = await fixture(t);
  const { keys, commits } = await manyPages(f, 8, 250);
  const stats = await f.run();
  assert.equal(stats.acknowledged, 8);
  assert.equal(stats.input_events, 2000);
  assert.equal(stats.publications, 2);
  assert.equal(commits(), 2);
  assert.equal(f.evaluations.size, keys.length);
  const byPage = new Map(f.published.map(row => [pageKey(row), row]));
  assert.equal(byPage.size, keys.length);
  for (const key of keys) {
    const row = byPage.get(pageKey(key));
    assert.equal(row.action, 'identify');
    assert.equal(row.submitted, key.submitted);
    assert.equal(row.payload.email, key.email);
    assert.equal(row.canonical_sha256, digest(key.email));
  }
  assert.equal((await f.run()).published, 0);
});

test('failure after grouped publication retains all inputs and retries evaluations without a new revision', async t => {
  const f = await fixture(t);
  const { commits } = await manyPages(f, 4, 100);
  const save = f.store.recordEvaluations;
  f.store.recordEvaluations = async () => { throw new Error('injected evaluation failure'); };
  await assert.rejects(f.run(), /injected evaluation/);
  assert.equal((await readdir(f.inbox)).filter(name => name.endsWith('.pending')).length, 4);
  assert.equal(f.published.length, 400);
  f.store.recordEvaluations = save;
  const recovered = await f.run();
  assert.equal(recovered.published, 0);
  assert.equal(recovered.acknowledged, 4);
  assert.equal(f.evaluations.size, 400);
  assert.equal(f.observations.length, 400);
  assert.equal(commits(), 1);
});

test('grouped intake coalesces a correction across sealed files and preserves adjacent pending input', async t => {
  const f = await fixture(t);
  await f.offer([f.form('first@example.org')]);
  await f.offer([f.form('second@example.org', true, 2000)]);
  await f.offer([f.form('third@example.org', false, 5000)]);
  await f.watermark(start + VISIT_MS + 2500);
  const first = await f.run();
  assert.equal(first.acknowledged, 2);
  assert.equal(first.published, 1);
  assert.equal(first.waiting_batches, 1);
  assert.equal(f.published[0].payload.email, 'second@example.org');
  assert.equal(f.observations.length, 3);
  await f.watermark(now);
  assert.equal((await f.run()).published, 0);
  assert.equal(f.published.length, 1);
});

test('group intake caps a late slot at one file and resumes the remainder in order', async t => {
  const f = await fixture(t);
  await manyPages(f, 5, 5);
  let clock = now;
  const save = f.store.recordEvaluations;
  f.store.recordEvaluations = async rows => { await save(rows); clock += 16000; };
  const first = await f.run({ now: () => clock, budgetMs: 12000 });
  assert.equal(first.acknowledged, 1);
  assert.equal(first.ready_batches, 4);
  assert.equal(first.oldest_ready_ms, start + 1000);
  assert.equal(first.published, 5);
  const rest = await f.run({ now: () => clock });
  assert.equal(rest.acknowledged, 4);
  assert.equal(rest.ready_batches, 0);
  assert.equal(f.published.length, 25);
});

test('early typed choice is revised on submission and rechecked without duplicate publication', async t=>{
  const f=await fixture(t);
  const typed=f.form('typed@example.org'), submitted=f.form('corrected@example.org',true,280000);
  await f.offer([typed]);
  await f.watermark(start+300000);
  const fast=()=>f.run({fast:true});
  const first=await fast();
  assert.equal(first.previewed,1);
  assert.equal(first.acknowledged,0);
  assert.equal(first.preview_through_ms,start+300000);
  assert.equal(f.published[0].payload.email,typed.email);
  assert.equal((await fast()).published,0);
  await f.offer([submitted]);
  assert.equal((await fast()).published,1);
  assert.equal(f.published[1].payload.email,submitted.email);
  assert.equal(f.published[1].source_result_id,f.published[0].source_result_id);
  await f.watermark(now);
  const settled=await fast();
  assert.equal(settled.acknowledged,2);
  assert.equal(settled.published,0);
  assert.deepEqual(await readdir(f.inbox),['through.json']);
});
