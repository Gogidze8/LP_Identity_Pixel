import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JsonlWriter } from '../src/server.mjs';
import { CaptureJournal } from '../src/capture-journal.mjs';

async function fixture(t, options = {}) {
  const logDir = await mkdtemp(path.join(tmpdir(), 'capture-logs-'));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  if (!await stat('/dev/shm').catch(() => null) || (await stat(logDir)).dev === (await stat('/dev/shm')).dev) {
    t.skip('requires /dev/shm and a separate temporary filesystem');
    return;
  }
  const journalDir = await mkdtemp('/dev/shm/capture-test-');
  t.after(() => rm(journalDir, { recursive: true, force: true }));
  const events = [];
  const writer = new JsonlWriter({ logDir, journalDir, maxBytes: 1024, ...options });
  writer.journal.report = event => events.push(event);
  await writer.initialize();
  const journal = writer.journal;
  clearInterval(journal.timer);
  const target = () => path.join(logDir, path.basename(writer.currentPath));
  async function read() {
    const data = await Promise.all((await readdir(logDir)).sort().map(f => readFile(path.join(logDir, f), 'utf8')));
    return data.join('').split('\n').filter(Boolean).map(line => JSON.parse(line));
  }
  return { logDir, journalDir, writer, journal, target, events, read };
}

test('misconfigured journal fails closed before touching existing logs', async () => {
  await assert.rejects(new CaptureJournal({ dir: tmpdir(), logDir: tmpdir() }).initialize(), /separate filesystem/);
  assert.throws(() => new JsonlWriter({ journalDir: 'hot', retentionFiles: 1 }), /external/);
});

test('slow archive never blocks receipt, which still waits for the flushed journal', async t => {
  const gate = Promise.withResolvers();
  const mirror = Promise.withResolvers();
  const f = await fixture(t, { append: async (file, line, options) => {
    if (line) {
      assert.equal(options.flush, true);
      await gate.promise;
    }
    await appendFile(file, line, options);
  } });
  if (!f) return;
  const { writer, journal, read, journalDir } = f;
  let received = false;
  const first = writer.write({ i: 0 }).then(() => { received = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received, false);
  gate.resolve();
  await first;
  assert.equal((await stat(writer.currentPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(writer.currentPath, 'utf8')), { i: 0 });
  const original = journal.copy.bind(journal);
  journal.copy = async (...args) => { await mirror.promise; await original(...args); };
  journal.tick();
  const records = Array.from({ length: 60 }, (_, i) => ({ i: i+1, data: '✓'.repeat(60) }));
  await Promise.all(records.map(record => writer.write(record)));
  assert.deepEqual(await read(), []);
  assert.ok(journal.segments.length > 1);
  mirror.resolve();
  await writer.close();
  assert.deepEqual(await read(), [{ i: 0 }, ...records]);
  assert.deepEqual(await readdir(journalDir), []);
  assert.equal(journal.used, 0);
});

test('restart resumes a partial UTF-8 copy in place and ignores only the uncommitted tail', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { writer, target, logDir, journalDir, read, events } = f;
  const records = [{ n: 1 }, { n: '✓' }];
  for (const record of records) await writer.write(record);
  const raw = await readFile(writer.currentPath);
  await writeFile(target(), raw.subarray(0, raw.indexOf(0xe2) + 1));
  const ino = (await stat(target())).ino;
  await appendFile(writer.currentPath, '{"n":');
  const recovery = new CaptureJournal({ dir: journalDir, logDir, report: e => events.push(e) });
  await recovery.initialize();
  await recovery.close();
  assert.equal((await stat(target())).ino, ino);
  assert.equal(events[0].incomplete_bytes, 5);
  assert.deepEqual(await read(), records);
  assert.deepEqual(await readdir(journalDir), []);
});

test('a different or overlong existing log cannot be overwritten or silently accepted', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { writer, target, logDir, journalDir } = f;
  await writer.write({ n: 1 });
  for (const text of ['oops', 'longer than expected']) {
    await writeFile(target(), text);
    const recovery = new CaptureJournal({ dir: journalDir, logDir, report: () => {} });
    await assert.rejects(recovery.initialize(), /prefix mismatch|length/);
    assert.equal(await readFile(target(), 'utf8'), text);
    assert.deepEqual(JSON.parse(await readFile(writer.currentPath, 'utf8')), { n: 1 });
  }
});

test('partial private append fails its caller and does not corrupt subsequent records', async t => {
  let fail = true;
  const f = await fixture(t, { append: async (file, line, options) => {
    if (line && fail) {
      fail = false;
      await appendFile(file, line.slice(0, 3));
      throw new Error('injected write failure');
    }
    return appendFile(file, line, options);
  } });
  if (!f) return;
  await assert.rejects(f.writer.write({ n: 1 }), /injected/);
  await f.writer.write({ n: 2 });
  await f.writer.close();
  assert.deepEqual(await f.read(), [{ n: 2 }]);
});

test('archive failure retains source, refuses overflow and retries without duplicating a prefix', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { writer, journal, target, events, read } = f;
  await writer.write({ i: 0 });
  const copy = journal.copy.bind(journal);
  journal.copy = async () => {
    await writeFile(target(), '{"i');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  journal.tick();
  await journal.running;
  assert.equal(events[0].code, 'ENOSPC');
  journal.limit = journal.used;
  await assert.rejects(writer.write({ i: 1 }), { code: 'LISTENER_BUSY' });
  assert.deepEqual(JSON.parse(await readFile(writer.currentPath, 'utf8')), { i: 0 });
  journal.copy = copy;
  await writer.close();
  assert.deepEqual(await read(), [{ i: 0 }]);
});

test('multi-block copies and repeated drains are byte exact', async t => {
  const f = await fixture(t, { maxBytes: 8 << 20 });
  if (!f) return;
  const data = 'α'.repeat(1100000);
  await f.writer.write({ data });
  await f.journal.drain();
  await f.journal.drain();
  await f.writer.write({ i: 2 });
  await f.writer.close();
  assert.deepEqual(await f.read(), [{ data }, { i: 2 }]);
});

test('health reports stalled copies, write errors and recovery without payloads', async t => {
  const f = await fixture(t);
  if (!f) return;
  const j = f.journal;
  j.statusFile = path.join(f.logDir, 'health');
  const observe = async () => {
    await j.observe();
    return JSON.parse(await readFile(j.statusFile, 'utf8'));
  };
  assert.equal((await observe()).healthy, true);
  await f.writer.write({ data: 'private' });
  j.started = Date.now() - 65000;
  j.running = Promise.resolve();
  const status = await observe();
  assert.equal(status.healthy, false);
  assert.ok(status.pending_bytes > 0);
  assert.ok(!JSON.stringify(status).includes('private'));
  j.running = null;
  j.writeFailed = true;
  assert.equal((await observe()).healthy, false);
  await f.writer.write({ i: 2 });
  await j.drain();
  assert.equal((await observe()).healthy, true);
  assert.equal((await observe()).pending_bytes, 0);
  await f.writer.close();
});
