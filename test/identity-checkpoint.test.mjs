import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, readdir, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicState, readCheckpoint, runCheckpointed, rangePlan, utcTime } from '../src/identity-checkpoint.mjs';
import { candidateSql, parseArguments, resolveWindow, readConfig } from '../src/identity-enrich.mjs';

const at = Date.parse('2026-10-24T06:00:00Z');
async function fixture(fn) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'identity-checkpoint-'));
  try { await fn(path.join(directory, 'progress.json'), directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
const stats = { seen: 1, processed: 1, inserted: 1, invalid: 0, errors: 0 };

test('a 2.5-hour lock gap resumes the whole missing interval with overlap', () => fixture(async file => {
  await atomicState(file, { version: 1, completed_until: '2026-10-24T03:15:00Z' });
  const ranges = [];
  const result = await runCheckpointed({ file, now: () => at, runRange: async range => { ranges.push(range); return stats; } });
  assert.equal(ranges[0].start, '2026-10-24T02:45:00.000Z');
  assert.equal(ranges[0].end, '2026-10-24T03:45:00.000Z');
  assert.equal(result.caught_up, true);
  assert.equal(result.completed_until, '2026-10-24T05:58:00.000Z');
  for (let i = 1; i < ranges.length; i++) assert.ok(Date.parse(ranges[i].start) < Date.parse(ranges[i - 1].end));
}));

test('failed writes do not advance a window; restart resumes from last durable boundary', () => fixture(async file => {
  await atomicState(file, { version: 1, completed_until: '2026-10-24T03:00:00Z' });
  let calls = 0;
  await assert.rejects(runCheckpointed({ file, now: () => at, runRange: async () => {
    if (++calls === 2) throw new Error('database acknowledgement lost');
    return stats;
  } }), /acknowledgement/);
  assert.equal((await readCheckpoint(file)).completed_until, '2026-10-24T03:30:00.000Z');
  const resumed = [];
  await runCheckpointed({ file, now: () => at, runRange: async range => { resumed.push(range); return stats; } });
  assert.equal(resumed[0].start, '2026-10-24T03:00:00.000Z');
  assert.equal((await readCheckpoint(file)).completed_until, '2026-10-24T05:58:00.000Z');
}));

test('invalid and unacknowledged outcomes never mark a range complete', () => fixture(async file => {
  for (const change of [{ invalid: 1 }, { inserted: 0 }, { seen: 2 }]) {
    await assert.rejects(runCheckpointed({ file, now: () => at, runRange: async () => ({ ...stats, ...change }) }), /not advanced/);
    assert.equal(await readCheckpoint(file), null);
  }
}));

test('persisted semantic errors stay visible without starving later windows', () => fixture(async file => {
  const result = await runCheckpointed({ file, now: () => at, runRange: async () => ({ ...stats, errors: 1 }) });
  assert.equal(result.caught_up, true);assert.equal(result.error_results, 1);
  assert.equal((await readCheckpoint(file)).last_window.stats.errors, 1);
}));

test('window and runtime budgets finish active work and retain the remaining backlog', () => fixture(async file => {
  await atomicState(file, { version: 1, completed_until: '2026-10-22T00:00:00Z' });
  let clock = at;
  const result = await runCheckpointed({ file, now: () => clock, runRange: async () => { clock += 250000; return stats; } });
  assert.equal(result.windows, 1); assert.equal(result.caught_up, false);
  assert.equal(result.completed_until, '2026-10-22T00:30:00.000Z');
  const bounded = await runCheckpointed({ file, now: () => at, maxWindows: 2, runRange: async () => stats });
  assert.equal(bounded.windows, 2); assert.equal(bounded.caught_up, false);
}));

test('restart after a completed checkpoint performs no unnecessary scan', () => fixture(async file => {
  await atomicState(file, { version: 1, completed_until: '2026-10-24T05:58:00Z' });
  const result = await runCheckpointed({ file, now: () => at, runRange: async () => assert.fail('unexpected scan') });
  assert.equal(result.windows, 0); assert.equal(result.caught_up, true);
}));

test('corrupt, unsupported and future checkpoints fail closed', () => fixture(async file => {
  for (const body of ['truncated{', JSON.stringify({ version: 2, completed_until: '2026-10-24T03:00:00Z' }), JSON.stringify({ version: 1, completed_until: '2026-10-25T03:00:00Z' })]) {
    await writeFile(file, body);
    await assert.rejects(runCheckpointed({ file, now: () => at, runRange: async () => assert.fail('must not reset') }));
    assert.equal(await readFile(file, 'utf8'), body);
  }
}));

test('atomic private state replacement leaves no temporary files', () => fixture(async (file, directory) => {
  await atomicState(file, { version: 1, completed_until: '2026-10-24T03:00:00Z' });
  await atomicState(file, { version: 1, completed_until: '2026-10-24T03:30:00Z' });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), ['progress.json']);
  await mkdir(path.join(directory, 'blocked'));
  await assert.rejects(atomicState(path.join(directory, 'blocked'), { value: 1 }));
  assert.equal((await readCheckpoint(file)).completed_until, '2026-10-24T03:30:00.000Z');
  assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false);
}));

test('UTC bounds reject invalid dates and SQL input', () => {
  for (const value of ['2026-02-30T00:00:00Z', '2026-10-24T00:00:00+01:00', "2026-10-24T00:00:00Z' OR 1=1", 'invalid']) assert.throws(() => utcTime(value));
  assert.equal(utcTime('2026-10-24T00:00:00Z'), '2026-10-24T00:00:00.000Z');
  const plan = rangePlan(null, { now: at });
  assert.equal(plan.end, at - 120000); assert.ok(plan.start < plan.end);
});

test('partial/dry/history runs cannot advance incremental state', () => {
  for (const extra of [['--limit', '1'], ['--dry-run'], ['--backfill'], ['--refresh'], ['--start', '2026-10-24T01:00:00Z', '--end', '2026-10-24T02:00:00Z']]) {
    assert.throws(() => parseArguments(['--checkpoint', '/tmp/progress', ...extra]), /normal incremental/);
  }
  assert.throws(() => parseArguments(['--start', '2026-10-24T01:00:00Z']), /together/);
  assert.throws(() => parseArguments(['--start', '2026-10-24T02:00:00Z', '--end', '2026-10-24T01:00:00Z']), /precede/);
});

test('both hash branches use the same fixed half-open source window', () => {
  const sql = candidateSql(parseArguments(['--start', '2026-10-24T01:00:00Z', '--end', '2026-10-24T02:00:00Z']));
  assert.equal((sql.match(/received_at >= parseDateTime64BestEffort/g) || []).length, 2);
  assert.equal((sql.match(/received_at < parseDateTime64BestEffort/g) || []).length, 2);
  assert.ok(!sql.includes('now()'));
  assert.match(candidateSql(parseArguments(['--backfill'])), /GROUP BY source_pixel_id/);
  assert.ok(!candidateSql(parseArguments(['--backfill'])).includes('received_at >='));
});

test('stream failure and lost batch acknowledgement leave checkpoint unchanged', () => fixture(async file => {
  const options = parseArguments(['--since-minutes', '30']);
  const config = { ...readConfig({}), batchSize: 1 };
  async function* rows() {
    yield { source_pixel_id: '5d81440d-520a-48e0-966f-ffa240bcb832', pppid: 'page', input_hash_type: 'md5', input_hash: 'a'.repeat(32), observed_at: '2026-10-24 03:00:00' };
    throw new Error('truncated source stream');
  }
  const saved = new Set();
  const processBatch = async (batch, _registry, _config, _options, counts) => {
    for (const candidate of batch) saved.add(candidate.sourceResultId);
    counts.inserted += batch.length;
  };
  await assert.rejects(runCheckpointed({ file, now: () => at, runRange: range => resolveWindow({ ...options, ...range }, config, [], { rows, processBatch }) }), /truncated/);
  assert.equal(saved.size, 1); assert.equal(await readCheckpoint(file), null);
  await assert.rejects(runCheckpointed({ file, now: () => at, runRange: range => resolveWindow({ ...options, ...range }, config, [], { rows, processBatch: async (...args) => { await processBatch(...args); throw Error('ACK lost'); } }) }), /ACK/);
  assert.equal(saved.size, 1, 'repeated immutable result key remains the same');
  assert.equal(await readCheckpoint(file), null);
}));
