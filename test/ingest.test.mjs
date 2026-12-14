import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, appendFile, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createClickHouseClient, completeLines, parseArgs, replayBatch, runIngest, statusQuery } from '../src/ingest.mjs';
import { rawRow, organizedRow, payloadRow } from '../src/transform.mjs';

const record = (id, payload = { tag: 'li', data: { md5: 'Ab'.repeat(16) } }) => ({
  request_id: id, timestamp: '2026-09-17T12:00:00.000Z', request: { method: 'POST', host: 'cdn.rktad.com', url: '/id', body: { data: Buffer.from(JSON.stringify(payload)).toString('base64') } },
});
function fakeClient(known = new Map(), reject = () => false) {
  const calls = [];
  return {
    calls, known,
    async statuses(ids) { calls.push({ ids }); return new Map(ids.filter((id) => known.has(id)).map((id) => [id, known.get(id)])); },
    async insert(table, rows) {
      calls.push({ table, rows });
      const error = reject(table, rows);
      if (error) throw new Error(typeof error === 'string' ? error : 'unavailable');
      if (table === 'pixel_identity.ingest_status') for (const row of rows) known.set(row.request_id, row);
    },
  };
}
async function directory(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ingest-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('status queries are bounded by request IDs and escape literal input', () => {
  const query = statusQuery(["a' OR 1=1 --", 'b\\c']);
  assert.match(query, /WHERE request_id IN/);
  assert.match(query, /max\(raw_done\)/);
  assert.match(query, /max_result_rows=500/);
  assert.ok(query.includes("'a\\' OR 1=1 --'"));
  assert.ok(query.includes("'b\\\\c'"));
  assert.throws(() => statusQuery(Array(501).fill('a')), /1–500/);
});

test('bounded batch keeps old completion and persists only combined 111 status', async () => {
  const client = fakeClient(new Map([['partial', { raw_done: 1, organized_done: 0, payload_done: 1 }], ['complete', { raw_done: 1, organized_done: 1, payload_done: 1 }]]));
  const result = await replayBatch([record('partial'), record('new'), record('complete')], { client });
  assert.equal(result.complete, true);
  assert.equal(result.stats.skipped, 1);
  assert.deepEqual(client.calls.find((call) => call.table === 'pixel_identity.raw_requests').rows.map((row) => row.request_id), ['new']);
  const statuses = client.calls.find((call) => call.table === 'pixel_identity.ingest_status').rows;
  assert.deepEqual(statuses.map((row) => [row.request_id, row.raw_done, row.organized_done, row.payload_done]), [['partial', 1, 1, 1], ['new', 1, 1, 1]]);
});

test('one transform exception retains raw, allows following records and never marks bad record complete', async () => {
  const client = fakeClient();
  const failures = [];
  const result = await replayBatch([record('bad'), record('later')], {
    client, onFailure: async (entry) => failures.push(entry),
    transforms: { rawRow, payloadRow, organizedRow: (row) => { if (row.request_id === 'bad') throw new Error('bad field'); return organizedRow(row); } },
  });
  assert.equal(result.complete, false);
  assert.equal(result.stats.transform_errors, 1);
  assert.equal(result.stats.raw, 2);
  assert.equal(result.stats.payloads, 2);
  assert.equal(failures[0].request_id, 'bad');
  assert.equal(client.known.has('bad'), false);
  assert.equal(client.known.get('later').organized_done, 1);
});

test('malformed typed payload fields do not poison replay and raw remains exact', async () => {
  const bad = record('bad', { tag: 'li', data: { md5: 32, sha256: {}, tuid: [] }, url: { bad: true }, b: [], run: 7, ts: 'nonsense' });
  const client = fakeClient();
  const result = await replayBatch([bad, record('later')], { client });
  assert.equal(result.complete, true);
  assert.equal(result.stats.raw, 2);
  assert.equal(client.calls.find((call) => call.table === 'pixel_identity.raw_requests').rows[0].body_data, bad.request.body.data);
  assert.equal(client.calls.find((call) => call.table === 'pixel_identity.payloads').rows[0].md5, '');
});

test('bad database row is isolated without losing other requests or marking failed ID complete', async () => {
  const client = fakeClient(new Map(), (table, rows) => table === 'pixel_identity.organized' && rows.some((row) => row.request_id === 'bad') ? 'Code: 27. CANNOT_PARSE_INPUT_ASSERTION_FAILED' : false);
  const result = await replayBatch([record('first'), record('bad'), record('later')], { client });
  assert.equal(result.complete, false);
  assert.equal(result.stats.failed_records, 1);
  assert.equal(client.known.has('bad'), false);
  assert.equal(client.known.get('first').raw_done, 1);
  assert.equal(client.known.get('later').raw_done, 1);
});

test('database outage retries at batch granularity and emits no incomplete status', async () => {
  const client = fakeClient(new Map(), (table) => table === 'pixel_identity.organized');
  const result = await replayBatch([record('first'), record('later')], { client });
  assert.equal(result.complete, false);
  assert.equal(client.calls.filter((call) => call.table === 'pixel_identity.organized').length, 2);
  assert.equal(client.calls.filter((call) => call.table === 'pixel_identity.ingest_status').length, 0);
});

test('GET records finish payload path without a fabricated payload row', async () => {
  const client = fakeClient();
  const row = record('get'); row.request.method = 'GET'; row.request.url = '/sync/resolve';
  await replayBatch([row], { client });
  assert.equal(client.calls.some((call) => call.table === 'pixel_identity.payloads'), false);
  assert.equal(client.known.get('get').payload_done, 1);
});

test('checkpoint resumes exact UTF-8 byte offset, newest-first, and completes old history over bounded runs', async (t) => {
  const dir = await directory(t);
  const newest = path.join(dir, 'requests-new.jsonl');
  const oldest = path.join(dir, 'requests-old.jsonl');
  await writeFile(newest, `${JSON.stringify(record('new-1', { data: {}, url: 'https://site.example/café' }))}\n${JSON.stringify(record('new-2'))}\n`);
  await writeFile(oldest, `${JSON.stringify(record('old-1'))}\n`);
  await utimes(oldest, new Date(0), new Date(0));
  const checkpoint = path.join(dir, 'state.json');
  const options = parseArgs(['--log-dir', dir, '--all-history', '--checkpoint', checkpoint, '--max-records', '1']);
  const client = fakeClient();
  const first = await runIngest(options, { client });
  assert.equal(first.records, 1);
  const state = JSON.parse(await readFile(checkpoint, 'utf8'));
  assert.equal(state.files[newest].offset, Buffer.byteLength(`${JSON.stringify(record('new-1', { data: {}, url: 'https://site.example/café' }))}\n`));
  await runIngest(options, { client });
  await runIngest(options, { client });
  assert.deepEqual(client.calls.filter((call) => call.ids).map((call) => call.ids), [['new-1'], ['new-2'], ['old-1']]);
});

test('failed batch atomically checkpoints pending bytes and successful retry repairs them', async (t) => {
  const dir = await directory(t);
  const filename = path.join(dir, 'requests-one.jsonl');
  await writeFile(filename, `${JSON.stringify(record('one'))}\n`);
  const options = parseArgs(['--log-dir', dir, '--all-history', '--checkpoint', path.join(dir, 'state.json')]);
  let outage = true;
  const client = fakeClient(new Map(), (table) => outage && table === 'pixel_identity.payloads');
  const first = await runIngest(options, { client, onFailure: async () => {} });
  assert.equal(first.success, false);
  const failed = JSON.parse(await readFile(options.checkpoint, 'utf8')).files[filename];
  assert.deepEqual(failed.pending, [{ start: 0, end: failed.offset }]);
  outage = false;
  assert.equal((await runIngest(options, { client })).success, true);
  const recovered = JSON.parse(await readFile(options.checkpoint, 'utf8')).files[filename];
  assert.equal(recovered.offset, Buffer.byteLength(await readFile(filename, 'utf8')));
  assert.deepEqual(recovered.pending, []);
});

test('partial trailing line is retained until newline arrives', async (t) => {
  const dir = await directory(t);
  const filename = path.join(dir, 'requests-one.jsonl');
  await writeFile(filename, 'one\r\ntwo');
  const first = []; for await (const item of completeLines(filename)) first.push(item);
  assert.deepEqual(first, [{ line: 'one', start: 0, end: 5 }]);
  await appendFile(filename, '\n');
  const second = []; for await (const item of completeLines(filename, 5)) second.push(item);
  assert.deepEqual(second, [{ line: 'two', start: 5, end: 9 }]);
});

test('filtered verification cannot advance production history checkpoints', () => {
  assert.throws(() => parseArgs(['--since-minutes', '10', '--checkpoint', '/tmp/state']), /unfiltered/);
  assert.throws(() => parseArgs(['--all-history', '--file', '/tmp/file', '--checkpoint', '/tmp/state']), /unfiltered/);
});

test('ClickHouse client forces synchronous inserts and caps response bytes', async () => {
  let requestUrl;
  const client = createClickHouseClient({ fetchImpl: async (url) => { requestUrl = url; return new Response(new Uint8Array(2 * 1024 * 1024 + 1)); } });
  await assert.rejects(client.statuses(['id']), /exceeds/);
  assert.match(requestUrl, /async_insert=0/);
  assert.match(requestUrl, /wait_end_of_query=1/);
});

test('ClickHouse deadline aborts response-body consumption too', async () => {
  const client = createClickHouseClient({ timeoutMs: 15, fetchImpl: async (_url, options) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{'));
      options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
    },
  })) });
  const keepAlive = setTimeout(() => {}, 100);
  try { await assert.rejects(client.statuses(['id']), /timeout|aborted/i); }
  finally { clearTimeout(keepAlive); }
});

test('HTTP 200 with a late ClickHouse INSERT exception is not accepted as success', async () => {
  const client = createClickHouseClient({ fetchImpl: async () => new Response('Code: 241. DB::Exception: Memory limit exceeded', { status: 200 }) });
  await assert.rejects(client.insert('pixel_identity.raw_requests', [record('one')]), /unexpected ClickHouse INSERT response.*Code: 241/);
});

test('permanent malformed first line cannot starve later valid lines across max-two runs', async (t) => {
  const dir = await directory(t);
  const filename = path.join(dir, 'requests-one.jsonl');
  const bad = '{broken}\n';
  await writeFile(filename, bad + ['good1', 'good2', 'good3'].map((id) => JSON.stringify(record(id)) + '\n').join(''));
  const options = parseArgs(['--log-dir', dir, '--all-history', '--checkpoint', path.join(dir, 'state.json'), '--max-records', '2']);
  const client = fakeClient();
  for (let run = 0; run < 3; run++) {
    const result = await runIngest(options, { client, onFailure: async () => {} });
    assert.ok(result.considered <= 2);
    assert.equal(result.success, false);
    assert.equal(result.pending_ranges, 1);
  }
  assert.deepEqual([...client.known.keys()], ['good1', 'good2', 'good3']);
  const state = JSON.parse(await readFile(options.checkpoint, 'utf8')).files[filename];
  assert.equal(state.offset, Buffer.byteLength(await readFile(filename, 'utf8')));
  assert.deepEqual(state.pending, [{ start: 0, end: Buffer.byteLength(bad) }]);
});

test('pending retry cursor passes permanent first failure to recover later transient failures', async (t) => {
  const dir = await directory(t);
  const filename = path.join(dir, 'requests-one.jsonl');
  await writeFile(filename, ['bad', 'recover', 'forward1', 'forward2'].map((id) => JSON.stringify(record(id)) + '\n').join(''));
  const options = parseArgs(['--log-dir', dir, '--all-history', '--checkpoint', path.join(dir, 'state.json'), '--max-records', '2']);
  let firstRun = true;
  const client = fakeClient(new Map(), (table, rows) => table === 'pixel_identity.payloads' && rows.some((row) => row.request_id === 'bad' || (firstRun && row.request_id === 'recover')) ? 'Code: 27. CANNOT_PARSE_INPUT_ASSERTION_FAILED' : false);
  await runIngest(options, { client, onFailure: async () => {} });
  firstRun = false;
  await runIngest(options, { client, onFailure: async () => {} });
  await runIngest(options, { client, onFailure: async () => {} });
  assert.equal(client.known.has('bad'), false);
  assert.equal(client.known.has('recover'), true);
  assert.equal(client.known.has('forward1'), true);
  assert.equal(client.known.has('forward2'), true);
  const pending = JSON.parse(await readFile(options.checkpoint, 'utf8')).files[filename].pending;
  assert.deepEqual(pending, [{ start: 0, end: Buffer.byteLength(JSON.stringify(record('bad')) + '\n') }]);
});

test('failed checkpoint save cannot lose an unresolved range or advance durable scan progress', async (t) => {
  const dir = await directory(t);
  const filename = path.join(dir, 'requests-one.jsonl');
  const bad = '{broken}\n';
  await writeFile(filename, bad + JSON.stringify(record('good')) + '\n');
  const checkpoint = path.join(dir, 'state.json');
  const initial = { version: 1, files: {} };
  await writeFile(checkpoint, JSON.stringify(initial));
  const options = parseArgs(['--log-dir', dir, '--all-history', '--checkpoint', checkpoint]);
  const client = fakeClient();
  await assert.rejects(runIngest(options, { client, onFailure: async () => {}, persistCheckpoint: async (_path, state) => {
    assert.deepEqual(state.files[filename].pending, [{ start: 0, end: Buffer.byteLength(bad) }]);
    throw new Error('simulated atomic save failure');
  } }), /simulated atomic save failure/);
  assert.deepEqual(JSON.parse(await readFile(checkpoint, 'utf8')), initial);
  await runIngest(options, { client, onFailure: async () => {} });
  assert.deepEqual(JSON.parse(await readFile(checkpoint, 'utf8')).files[filename].pending, [{ start: 0, end: Buffer.byteLength(bad) }]);
  assert.equal(client.known.has('good'), true);
});

const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const done = { raw_done: 1, organized_done: 1, payload_done: 1 };

async function prefetchFixture(t, lines, env = '1') {
  const dir = await directory(t);
  const filename = path.join(dir, 'requests-prefetch.jsonl');
  const checkpoint = path.join(dir, 'checkpoint.json');
  const rows = lines.map(x => (typeof x === 'string' ? x : JSON.stringify(x)) + '\n');
  await writeFile(filename, rows.join(''));
  const opts = parseArgs(['--log-dir', dir, '--all-history', '--checkpoint', checkpoint], { INGEST_STATUS_PREFETCH: env });
  const ends = rows.map(str => Buffer.byteLength(str));
  for (let i = 1; i < ends.length; i++) ends[i] += ends[i - 1];
  const known = new Map(lines.filter(r => r.request_id && r.event !== 'bot_blocked').map(r => [r.request_id, done]));
  const client = fakeClient(known);
  const reads = [], saves = [];
  client.prefetchStatuses = async ids => {
    reads.push(ids.length);
    return new Map(ids.filter(id => known.has(id)).map(id => [id, known.get(id)]));
  };
  async function save(file, state) {
    saves.push(structuredClone(state.files[filename]));
    await writeFile(file, JSON.stringify(state));
  }
  const run = (extra = {}) => runIngest(opts, { client, onFailure: async () => {}, persistCheckpoint: save, ...extra });
  return { client, known, reads, saves, save, run, opts, ends, checkpoint, filename };
}

test('status prefetch leaves all write batches, flags, holes and durable boundaries unchanged', async t => {
  const events = Array.from({ length: 2440 }, (_, i) => i % 31 === 0
    ? { event: 'bot_blocked', request_id: uuid(i) } : record(uuid(i)));
  events[877] = '{bad';
  const results = [];
  for (const enabled of ['0', '1']) {
    const { client, reads, saves, run, ends, checkpoint: expectedPath } = await prefetchFixture(t, events, enabled);
    client.known.set(uuid(1234), { ...done, organized_done: 0 });
    client.known.delete(uuid(1794));
    const { checkpoint, elapsed_seconds, ...stats } = await run();
    assert.equal(checkpoint, expectedPath);
    assert.ok(elapsed_seconds >= 0);
    assert.deepEqual(reads, enabled === '1' ? [1999] : []);
    assert.deepEqual(saves.slice(0, 5).map(s => s.offset), [499, 999, 1499, 1999, 2439].map(i => ends[i]));
    assert.equal(stats.pending_ranges, 1);
    assert.deepEqual(saves.at(-1).pending, [{ start: ends[876], end: ends[877] }]);
    const inserts = client.calls.filter(c => c.table);
    for (const call of inserts) {
      assert.ok(call.rows.length <= 500);
      if (call.table.endsWith('ingest_status')) {
        for (const r of call.rows) assert.equal(r.raw_done * r.payload_done * r.organized_done, 1);
      }
    }
    results.push({ stats, writes: inserts.map(c => [c.table, c.rows.map(r => r.request_id)]) });
  }
  assert.deepEqual(results[0], results[1]);
});

test('incomplete live records are refreshed after prior batch acknowledgement', async t => {
  const x = await prefetchFixture(t, Array.from({ length: 1000 }, (_, i) => record(uuid(i))));
  x.known.delete(uuid(876));
  await x.run({ persistCheckpoint: async (...args) => { await x.save(...args); x.known.set(uuid(876), done); } });
  assert.deepEqual(x.reads, [1000]);
  assert.deepEqual(x.client.calls, [{ ids: [uuid(876)] }]);
  assert.equal(x.saves.length, 2);
});

test('duplicate or non-UUID keys and small byte budgets use the original status path', async t => {
  for (const kind of ['repeated', 'legacy', 'small']) {
    const events = Array.from({ length: 1200 }, (_, i) => record(uuid(i)));
    if (kind === 'repeated') events[800] = events[10];
    if (kind === 'legacy') events[400] = record('legacy');
    const x = await prefetchFixture(t, events);
    if (kind === 'small') x.opts.batchBytes = x.ends[499];
    assert.equal((await x.run()).success, true);
    assert.deepEqual(x.reads, []);
    assert.ok(x.client.calls.filter(c => c.ids).every(c => c.ids.length <= 500));
  }
});

test('prefetch failure or a failed second checkpoint never skips the uncommitted tail', async t => {
  const x = await prefetchFixture(t, Array.from({ length: 2000 }, (_, i) => record(uuid(i))));
  const working = x.client.prefetchStatuses;
  x.client.prefetchStatuses = async () => { throw Error('read timed out'); };
  await assert.rejects(x.run(), /timed out/);
  assert.equal(x.saves.length, 0);
  x.client.prefetchStatuses = working;
  await assert.rejects(x.run({ persistCheckpoint: async (...args) => {
    if (x.saves.length) throw Error('second checkpoint failed');
    await x.save(...args);
  } }), /second checkpoint/);
  assert.equal(JSON.parse(await readFile(x.checkpoint)).files[x.filename].offset, x.ends[499]);
  assert.equal((await x.run()).records, 1500);
  assert.deepEqual(x.reads, [2000, 1500]);
  assert.equal(x.saves.at(-1).offset, x.ends.at(-1));
});

test('time budget stops between 500-record commits even with a larger completed read', async t => {
  const x = await prefetchFixture(t, Array.from({ length: 2200 }, (_, i) => record(uuid(i))));
  let clock = 0;
  const stats = await x.run({ now: () => clock, persistCheckpoint: async (...args) => {
    await x.save(...args); clock = 200000;
  } });
  assert.equal(stats.records, 500);
  assert.equal(x.saves.length, 1);
  assert.equal(x.saves[0].offset, x.ends[499]);
  assert.equal((await x.run()).records, 1700);
});

test('prefetched reads enforce UUID, row and byte caps and preserve synchronous response checks', async () => {
  let calls = 0;
  const client = createClickHouseClient({ fetchImpl: async (target, options) => {
    calls++;
    assert.match(target, /wait_end_of_query=1/);
    assert.match(options.body, /max_result_rows=2000, max_result_bytes=2097152/);
    assert.ok(Buffer.byteLength(options.body) < 80000);
    return new Response(JSON.stringify({ request_id: uuid(44), ...done }) + '\n');
  } });
  const keys = Array.from({ length: 2000 }, (_, i) => uuid(i));
  for (const invalid of [[], [keys[0] + "'"], [...keys, uuid(2000)]]) await assert.rejects(client.prefetchStatuses(invalid));
  assert.equal((await client.prefetchStatuses(keys)).get(uuid(44)).raw_done, 1);
  assert.equal(calls, 1);
});
