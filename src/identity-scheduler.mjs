import { readFile } from 'node:fs/promises';
import { atomicState } from './identity-checkpoint.mjs';

export async function loadBackfillSchedule(file, now = Date.now()) {
  let value;
  try { value = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Backfill schedule is unreadable; refusing to reset it', { cause: error });
    value = { day: new Date(now).toISOString().slice(0,10) };
    await atomicState(file, value);
  }
  if (!/^\d{4}-\d\d-\d\d$/.test(value.day || '')) throw new Error('Invalid backfill schedule day');
  return value;
}

// Repeated slices commonly retain the exact persisted schedule. Avoid flushing
// identical bytes again, but acknowledge every actual transition durably before
// the caller may replace its in-memory schedule. This is not a checkpoint cache.
export async function persistBackfillSchedule(file, current, next, persist = atomicState) {
  if (JSON.stringify(current) === JSON.stringify(next)) return current;
  await persist(file, next);
  return next;
}

export function backfillPlan(schedule, { now = Date.now(), request = '', requestSource = 'results', hashTable = '', refreshUnmatched = true } = {}) {
  const date = new Date(now), day = date.toISOString().slice(0,10);
  let plan;
  if (request && schedule.completed_request !== request) {
    if (schedule.active_request && schedule.active_request.request !== request) throw new Error('Previous requested backfill is unfinished');
    plan = schedule.active_request || { cycle: `request:${request}`, request, source: requestSource,
      hashTable, refreshUnmatched, file: '/app/state/backfill-request-progress.json', kind: 'request' };
    if (plan.source !== requestSource || plan.hashTable !== hashTable || plan.refreshUnmatched !== refreshUnmatched) throw new Error('Requested backfill options changed during a cycle');
  } else {
    plan = schedule.active_daily;
    if (!plan && day !== schedule.day && date.getUTCHours() * 60 + date.getUTCMinutes() >= 197) {
      plan = { cycle: `daily:${day}`, day, source: 'observations', hashTable: '', refreshUnmatched: true,
        file: '/app/state/backfill-progress.json', kind: 'daily' };
    }
  }
  if (!plan) return null;
  if (schedule.retry_cycle === plan.cycle && Date.parse(schedule.retry_after || '') > now) return null;
  return plan;
}

export function startBackfillPlan(schedule, plan) {
  return { ...schedule, [plan.kind === 'request' ? 'active_request' : 'active_daily']: plan };
}

export function finishBackfillSlice(schedule, plan, { code, progress, now = Date.now(), retryMs = 900000 }) {
  const next = { ...schedule };
  if (code !== 0 || !progress || progress.cycle !== plan.cycle) {
    next.retry_cycle = plan.cycle;
    next.retry_after = new Date(now + retryMs).toISOString();
    next.last_failure = { cycle: plan.cycle, at: new Date(now).toISOString(), exit_code: code ?? 128 };
    return next;
  }
  delete next.retry_cycle; delete next.retry_after;
  if (progress.status !== 'complete') return next;
  if (plan.kind === 'request') {
    next.completed_request = plan.request;
    next.last_request = { cycle: plan.cycle, completed_at: progress.completed_at, totals: progress.totals };
    delete next.active_request;
  } else {
    next.day = plan.day;
    next.last_daily = { cycle: plan.cycle, completed_at: progress.completed_at, totals: progress.totals };
    delete next.active_daily;
  }
  return next;
}

export function backfillArguments(plan, { maxSeconds = 90, pageSize = 5000 } = {}) {
  const args = ['--backfill','--backfill-state',plan.file,'--backfill-cycle',plan.cycle,
    '--backfill-source',plan.source,'--max-seconds',String(maxSeconds),'--page-size',String(pageSize)];
  if (plan.refreshUnmatched) args.push('--refresh-unmatched');
  if (plan.hashTable) args.push('--backfill-hash-table',plan.hashTable);
  return args;
}
