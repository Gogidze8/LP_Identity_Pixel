import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JsonlWriter } from '../src/server.mjs';
import { ChSink } from '../src/ch-sink.mjs';

const record = id => ({
  request_id: id, timestamp: '2026-09-17T06:00:00.000Z', duration_ms: 1,
  request: { method: 'POST', url: '/id', host: 'cdn.rktad.com', body: {
    data: Buffer.from(JSON.stringify({ tag: 'li', data: { md5: '0123456789abcdef0123456789abcdef' },
      url: 'https://example.com/', run: id, b: 'browser' })).toString('base64'),
  } },
});
const accepted = () => new Response('', { status: 200 });
const tableFor = url => new URL(url).searchParams.get('query').split(' ')[2];
const rowsFor = options => options.body.split('\n').map(line => JSON.parse(line));

test('arrivals during inserts coalesce instead of creating a continuous stream of tiny parts', async () => {
  const inserts = [];
  let sink, late = false;
  sink = new ChSink({ url: 'http://database.test', batchSize: 4, flushMs: 60000,
    fetchImpl: async (url, options) => {
      const table = tableFor(url), rows = rowsFor(options);
      inserts.push({ table, rows });
      if (table === 'pixel_identity.ingest_status' && !late) {
        late = true;
        sink.push(record('late-1'));
        sink.push(record('late-2'));
      }
      return accepted();
    } });
  try {
    for (let i = 0; i < 4; i++) sink.push(record('initial-' + i));
    await sink.flush();
    assert.deepEqual(inserts.filter(x => x.table === 'pixel_identity.raw_requests').map(x => x.rows.length), [4]);
    assert.equal(sink.pendingRecords, 2, 'late records remain accounted for while coalescing');
    assert.ok(sink.pendingBytes > 0);
    await sink.close();
    assert.deepEqual(inserts.filter(x => x.table === 'pixel_identity.raw_requests').map(x => x.rows.length), [4, 2]);
    assert.equal(inserts.filter(x => x.table === 'pixel_identity.ingest_status').flatMap(x => x.rows).length, 6);
    assert.equal(sink.pendingRecords, 0);
    assert.equal(sink.pendingBytes, 0);
  } finally { await sink.close(); }
});

test('low-volume records flush on the timer; a partial-table failure still leaves the entire batch replayable', async () => {
  const inserts = [];
  let didInsert;
  const inserted = new Promise(resolve => { didInsert = resolve; });
  const sink = new ChSink({ url: 'http://database.test', batchSize: 500, flushMs: 10,
    fetchImpl: async (url, options) => {
      const table = tableFor(url), rows = rowsFor(options);
      inserts.push({ table, rows });
      if (table === 'pixel_identity.payloads') { didInsert(); return new Response('failed', { status: 503 }); }
      return accepted();
    } });
  let deadlineTimer;
  try {
    sink.push(record('low-volume'));
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => reject(new Error('low-volume timer did not flush')), 1000);
    });
    await Promise.race([inserted, deadline]);
    await sink.flushPromise;
    assert.equal(inserts.filter(x => x.table === 'pixel_identity.raw_requests').length, 1);
    assert.equal(inserts.some(x => x.table === 'pixel_identity.ingest_status'), false);
    assert.equal(sink.pendingRecords, 0);
  } finally { clearTimeout(deadlineTimer); await sink.close(); }
});

test('default batches remain bounded under a blocked database and drain all accepted records at shutdown', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const inserts = [];
  let first = true;
  const sink = new ChSink({ url: 'http://database.test', fetchImpl: async (url, options) => {
    const table = tableFor(url), rows = rowsFor(options);
    inserts.push({ table, rows });
    if (first) { first = false; await gate; }
    return accepted();
  } });
  try {
    for (let i = 0; i < 2000; i++) assert.equal(sink.push(record('bounded-' + i)), true);
    assert.equal(sink.push(record('overflow')), false);
    assert.equal(sink.pendingRecords, 2000);
    release();
    await sink.close();
    const raw = inserts.filter(x => x.table === 'pixel_identity.raw_requests');
    assert.deepEqual(raw.map(x => x.rows.length), [500, 500, 500, 500]);
    const completed = inserts.filter(x => x.table === 'pixel_identity.ingest_status').flatMap(x => x.rows);
    assert.equal(new Set(completed.map(x => x.request_id)).size, 2000);
    assert.ok(completed.every(x => x.raw_done === 1 && x.organized_done === 1 && x.payload_done === 1));
    assert.equal(sink.pendingRecords, 0);
  } finally { release(); await sink.close(); }
});

test('a twelve-second filesystem pause completes live within the default bounded write deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release, aborted = false, first = true;
  const inserts = [];
  const sink = new ChSink({ url: 'http://database.test', batchSize: 1,
    fetchImpl: async (url, options) => {
      const table = tableFor(url), rows = rowsFor(options);
      inserts.push({ table, rows });
      if (first) {
        first = false;
        await new Promise((resolve, reject) => {
          release = resolve;
          options.signal.addEventListener('abort', () => { aborted = true; reject(options.signal.reason); }, { once: true });
        });
      }
      return accepted();
    } });
  try {
    sink.push(record('journal-pause'));
    t.mock.timers.tick(12000);
    assert.equal(aborted, false, 'the measured journal pause must not force a replay');
    release();
    await sink.close();
    assert.equal(inserts.filter(x => x.table === 'pixel_identity.ingest_status').flatMap(x => x.rows).length, 1);
    assert.equal(sink.pendingRecords, 0);
  } finally { release?.(); await sink.close(); t.mock.timers.reset(); }
});

test('a partial failed JSONL append rejects its caller but a later write uses a clean file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'capture-recover-'));
  let fail = true;
  const writer = new JsonlWriter({ logDir: dir, maxBytes: 1024, append: async (file, data, options) => {
    if (data && fail) {
      fail = false;
      await appendFile(file, '{"partial":', options);
      throw new Error('simulated disk failure');
    }
    return appendFile(file, data, options);
  } });
  try {
    await writer.initialize();
    await assert.rejects(writer.write({ first: true }), /disk failure/);
    await writer.write({ second: true });
    await writer.close();
    const contents = await Promise.all((await readdir(dir)).map(file => readFile(path.join(dir, file), 'utf8')));
    assert.ok(contents.includes('{"partial":'));
    assert.ok(contents.includes('{"second":true}\n'));
    assert.equal(writer.pendingBytes, 0);
    assert.equal(writer.pendingRecords, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('JSONL queue refuses overflow without acknowledging or poisoning later writes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'capture-bounds-'));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const writer = new JsonlWriter({ logDir: dir, maxBytes: 1024, queueMaxRecords: 1,
    append: async (file, data, options) => { if (data) await gate; return appendFile(file, data, options); } });
  try {
    await writer.initialize();
    const first = writer.write({ first: true });
    await assert.rejects(writer.write({ overflow: true }), { code: 'LISTENER_BUSY' });
    release();
    await first;
    await writer.write({ after: true });
    const text = await readFile(writer.currentPath, 'utf8');
    assert.deepEqual(text.trim().split('\n').map(JSON.parse), [{ first: true }, { after: true }]);
  } finally { release(); await writer.close(); await rm(dir, { recursive: true, force: true }); }
});

test('sink close waits for active insert and drains later batches with complete-only status', async () => {
  let release;
  let calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const inserts = [];
  const sink = new ChSink({ url: 'http://database.test', batchSize: 1, fetchImpl: async (url, options) => {
    inserts.push({ table: tableFor(url), rows: rowsFor(options) });
    assert.equal(new URL(url).searchParams.get('async_insert'), '0');
    if (++calls === 1) await gate;
    return accepted();
  } });
  sink.push(record('first'));
  sink.push(record('second'));
  let closed = false;
  const close = sink.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(closed, false);
  release();
  await close;
  assert.equal(inserts.filter(item => item.table === 'pixel_identity.raw_requests').length, 2);
  const status = inserts.filter(item => item.table === 'pixel_identity.ingest_status').flatMap(item => item.rows);
  assert.deepEqual(status.map(row => [row.raw_done, row.organized_done, row.payload_done]), [[1, 1, 1], [1, 1, 1]]);
  assert.equal(sink.pendingRecords, 0);
  assert.equal(sink.pendingBytes, 0);
});

test('partial table failure never publishes incomplete completion flags and later records continue', async () => {
  const inserts = [];
  let fail = true;
  const sink = new ChSink({ url: 'http://database.test', batchSize: 1, fetchImpl: async (url, options) => {
    const table = tableFor(url);
    inserts.push({ table, rows: rowsFor(options) });
    if (table === 'pixel_identity.organized' && fail) { fail = false; return new Response('unavailable', { status: 503 }); }
    return accepted();
  } });
  sink.push(record('failed'));
  sink.push(record('good'));
  await sink.close();
  assert.ok(inserts.some(item => item.table === 'pixel_identity.payloads' && item.rows[0].request_id === 'failed'));
  assert.deepEqual(inserts.filter(item => item.table === 'pixel_identity.ingest_status').flatMap(item => item.rows.map(row => row.request_id)), ['good']);
});

test('sink counts active records toward bounds and deadline aborts stalled inserts', async () => {
  const errors = [];
  const sink = new ChSink({ url: 'http://database.test', batchSize: 1, maxRecords: 2, timeoutMs: 15,
    onError: message => errors.push(message), fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
  assert.equal(sink.push(record('one')), true);
  assert.equal(sink.push(record('two')), true);
  assert.equal(sink.push(record('overflow')), false);
  assert.equal(sink.pendingRecords, 2);
  await sink.close();
  assert.equal(sink.pendingRecords, 0);
  assert.equal(sink.deferredRecords, 1);
  assert.ok(errors.some(message => message.includes('queue full')));
  assert.ok(errors.some(message => message.includes('deadline exceeded')));
});

test('sink byte bound rejects oversized entries and shutdown deadline leaves backlog in JSONL', async () => {
  const tiny = new ChSink({ url: 'http://database.test', maxBytes: 1 });
  assert.equal(tiny.push(record('large')), false);
  assert.equal(tiny.pendingBytes, 0);
  await tiny.close();
  const errors = [];
  const sink = new ChSink({ url: 'http://database.test', batchSize: 1, timeoutMs: 5000, closeTimeoutMs: 20,
    onError: message => errors.push(message), fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
  sink.push(record('active'));
  sink.push(record('queued'));
  const start = Date.now();
  await sink.close();
  assert.ok(Date.now() - start < 1000);
  assert.ok(errors.some(message => message.includes('shutdown deferred 1')));
});

test('sink insert deadline also covers a stalled response body', async () => {
  const errors = [];
  const sink = new ChSink({ url: 'http://database.test', batchSize: 1, timeoutMs: 15,
    onError: message => errors.push(message), fetchImpl: async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }); },
    }), { status: 200 }) });
  sink.push(record('stalled-body'));
  await sink.close();
  assert.ok(errors.some(message => message.includes('deadline exceeded')));
  assert.equal(sink.pendingRecords, 0);
});

test('HTTP 200 with a late ClickHouse error body cannot publish completion status', async () => {
  const inserts = [];
  const errors = [];
  const sink = new ChSink({ url: 'http://database.test', batchSize: 1,
    onError: message => errors.push(message), fetchImpl: async (url, options) => {
      assert.equal(new URL(url).searchParams.get('wait_end_of_query'), '1');
      const table = tableFor(url), rows = rowsFor(options);
      inserts.push({ table, rows });
      if (table === 'pixel_identity.raw_requests' && rows[0].request_id === 'late-error') {
        return new Response('Code: 241. DB::Exception: Memory limit exceeded\n', { status: 200 });
      }
      return accepted();
    },
  });
  sink.push(record('late-error'));
  sink.push(record('good-after-error'));
  await sink.close();
  assert.deepEqual(inserts.filter(item => item.table === 'pixel_identity.ingest_status')
    .flatMap(item => item.rows.map(row => row.request_id)), ['good-after-error']);
  assert.ok(errors.some(message => message.includes('nonempty insert response')));
  assert.equal(sink.pendingRecords, 0);
});
