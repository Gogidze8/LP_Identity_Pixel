import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

// Run an actual guard iteration with in-process probe responses. Force a burst
// of heartbeats during the audit, including one racing the final outcome.
for (const failed of [false, true]) {
  test(`guard heartbeats skip sync and cannot replace a durable ${failed ? 'failure' : 'success'}`, async t => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'guard-health-'));
    const previous = process.env.BOT_GUARD_STATE_DIR;
    const code = process.exitCode;
    process.env.BOT_GUARD_STATE_DIR = dir;
    t.after(async () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      process.exitCode = code;
      if (previous === undefined) delete process.env.BOT_GUARD_STATE_DIR;
      else process.env.BOT_GUARD_STATE_DIR = previous;
      await fs.rm(dir, { recursive: true, force: true });
    });
    const open = fs.open, syncs = [], writes = [];
    t.mock.method(fs, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file.startsWith(dir)) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { syncs.push(file); await sync(); };
        if (file.startsWith(join(dir, 'health.json.'))) writes.push(file);
      }
      return handle;
    });
    syncBuiltinESMExports();
    let tick, interval;
    t.mock.method(globalThis, 'setInterval', (callback, ms) => { tick = callback; interval = ms; });
    t.mock.method(http, 'request', (_url, { headers }, respond) => {
      const request = new EventEmitter();
      request.end = () => {
        const control = headers['User-Agent']?.includes('IdentityGuardProbe');
        const response = Readable.from(control ? [Buffer.from("pxv:'1.0.7'")] : []);
        response.statusCode = control ? 200 : 403;
        respond(response);
      };
      return request;
    });
    t.mock.method(globalThis, 'fetch', async () => {
      for (let i = 0; i < 5; i++) tick();
      return { ok: !failed, text: async () => '' };
    });
    const { main } = await import(`../scripts/bot-guard.mjs?failure=${failed}`);
    await main('once');
    assert.equal(process.exitCode, failed ? 1 : 0);
    assert.equal(interval, 15000);
    assert.equal(writes.length, 6);
    assert.deepEqual(syncs.filter(file => writes.includes(file)), [writes.at(-1)]);
    assert.equal(syncs.filter(file => file === dir).length, failed ? 1 : 3);
    assert.equal(syncs.length, failed ? 2 : 6);
    const file = join(dir, 'health.json');
    const state = JSON.parse(await fs.readFile(file));
    assert.equal(state.failed, failed);
    assert.equal(Boolean(state.last_success), !failed);
    assert.ok(Date.parse(state.heartbeat) >= Date.parse(state.started_at));
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal((await fs.readdir(dir)).length, failed ? 1 : 3);
  });
}
