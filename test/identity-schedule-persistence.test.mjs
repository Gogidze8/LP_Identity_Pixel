import test from 'node:test';
import assert from 'node:assert/strict';
import { persistBackfillSchedule, startBackfillPlan, finishBackfillSlice } from '../src/identity-scheduler.mjs';

const initial = { day: '2026-12-05' };
const plan = { kind: 'request', cycle: 'request:lookup', request: 'lookup', source: 'results',
  hashTable: 'pixel.target', refreshUnmatched: true, file: '/app/state/request.json' };
const progress = { cycle: plan.cycle, status: 'running' };
const now = Date.parse('2026-12-06T00:00:00Z');

test('already-active starts and successful partial slices skip byte-identical schedule writes', async () => {
  const active = startBackfillPlan(initial, plan);
  const noWrite = async () => assert.fail('identical schedule must not be written');
  assert.notEqual(startBackfillPlan(active, plan), active);
  assert.equal(await persistBackfillSchedule('schedule.json', active, startBackfillPlan(active, plan), noWrite), active);
  const partial = finishBackfillSlice(active, plan, { code: 0, progress, now });
  assert.notEqual(partial, active);
  assert.equal(await persistBackfillSchedule('schedule.json', active, partial, noWrite), active);
});

test('first activation, failure, cleared cooldown and completion all retain durable writes', async () => {
  let schedule = initial;
  const written = [];
  const persist = async (file, value) => { assert.equal(file, 'schedule.json'); written.push(structuredClone(value)); };
  const save = async next => { schedule = await persistBackfillSchedule('schedule.json', schedule, next, persist); };
  await save(startBackfillPlan(schedule, plan));
  await save(finishBackfillSlice(schedule, plan, { code: 1, progress, now }));
  assert.ok(schedule.retry_after);
  await save(finishBackfillSlice(schedule, plan, { code: 0, progress, now }));
  assert.equal(schedule.retry_after, undefined);
  await save(finishBackfillSlice(schedule, plan, { code: 0,
    progress: { ...progress, status: 'complete', completed_at: new Date(now).toISOString(), totals: { success: 12 } }, now }));
  assert.equal(written.length, 4);
  assert.equal(written[0].active_request.cycle, plan.cycle);
  assert.equal(written[1].last_failure.exit_code, 1);
  assert.equal(written[2].retry_cycle, undefined);
  assert.equal(written[3].completed_request, plan.request);
  assert.equal(schedule.active_request, undefined);
});

test('serialization differences are persisted even when object fields are semantically equal', async () => {
  const before = { day: '2026-12-05', completed_request: 'old' };
  const next = { completed_request: 'old', day: '2026-12-05' };
  let writes = 0;
  assert.equal(await persistBackfillSchedule('schedule.json', before, next, async () => { writes++; }), next);
  assert.equal(writes, 1);
});

test('in-memory state advances only after acknowledgement and never after persistence failure', async () => {
  let schedule = initial;
  const next = startBackfillPlan(initial, plan);
  let acknowledge, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const durable = new Promise(resolve => { acknowledge = resolve; });
  const saving = (async () => {
    schedule = await persistBackfillSchedule('schedule.json', schedule, next, async () => { entered(); await durable; });
  })();
  await started;
  assert.equal(schedule, initial);
  acknowledge(); await saving;
  assert.equal(schedule, next);
  const failed = finishBackfillSlice(schedule, plan, { code: 1, progress, now });
  await assert.rejects((async () => {
    schedule = await persistBackfillSchedule('schedule.json', schedule, failed, async () => { throw Error('fsync failed'); });
  })(), /fsync failed/);
  assert.equal(schedule, next);
  assert.equal(schedule.retry_after, undefined);
});
