import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, stat, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicObservation } from '../src/identity-checkpoint.mjs';

async function fixture(fn) {
  const directory = await mkdtemp(join(tmpdir(), 'identity-observation-'));
  try { await fn(join(directory, 'health.json'), directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test('monitoring replacement stays private and readers only see complete JSON', () => fixture(async (file, directory) => {
  const padding = 'x'.repeat(131072);
  await atomicObservation(file, { sequence: 0, padding });
  let done = false;
  const reader = (async () => {
    while (!done) {
      const value = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(value.padding, padding);
      assert.ok(Number.isInteger(value.sequence));
    }
  })();
  try {
    for (let sequence = 1; sequence <= 20; sequence++) await atomicObservation(file, { sequence, padding });
  } finally { done = true; await reader; }
  assert.equal(JSON.parse(await readFile(file, 'utf8')).sequence, 20);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), ['health.json']);
}));

test('failed monitoring serialization retains previous state and cleans temporary files', () => fixture(async (file, directory) => {
  await atomicObservation(file, { status: 'ok' });
  const circular = {}; circular.self = circular;
  await assert.rejects(atomicObservation(file, circular), /circular/i);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { status: 'ok' });
  assert.deepEqual(await readdir(directory), ['health.json']);
}));

test('only observational writes omit sync; durable state still syncs file then directory', () => fixture(async (file, directory) => {
  // Isolate filesystem instrumentation so parallel tests retain real fs methods.
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const originalOpen = fs.open, syncs = [];
    fs.open = async (...args) => {
      const handle = await originalOpen(...args);
      const originalSync = handle.sync.bind(handle);
      handle.sync = async () => { syncs.push(args[0]); await originalSync(); };
      return handle;
    };
    syncBuiltinESMExports();
    const { atomicObservation, atomicState } = await import(${JSON.stringify(new URL('../src/identity-checkpoint.mjs', import.meta.url).href)});
    await atomicObservation(${JSON.stringify(file)}, { mode: 'monitor' });
    assert.deepEqual(syncs, []);
    await atomicState(${JSON.stringify(file)}, { mode: 'checkpoint' });
    assert.equal(syncs.length, 2);
    assert.ok(syncs[0].startsWith(${JSON.stringify(file + '.')}));
    assert.ok(syncs[0].endsWith('.tmp'));
    assert.equal(syncs[1], ${JSON.stringify(directory)});
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]);
}));
