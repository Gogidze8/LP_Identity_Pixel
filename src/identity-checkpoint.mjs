import { open, readFile, rename, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function utcTime(value, label = 'time') {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) throw new Error(`${label} must be a UTC ISO timestamp`);
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19)) throw new Error(`${label} is invalid`);
  return new Date(time).toISOString();
}

// Sync the file and its directory; an interrupted replacement retains the old
// checkpoint. No identifiers or profile data belong in these operational files.
export async function atomicState(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(value) + '\n');
    await handle.sync();
    await handle.close(); handle = null;
    await rename(temporary, file);
    const directory = await open(path.dirname(file), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally {
    if (handle) await handle.close();
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

// Monitoring snapshots are replaceable observations, never recovery state. Keep
// readers protected from partial JSON without forcing unrelated dirty disk data
// to stable storage. A power loss may discard this snapshot; checkpoints, outbox
// entries and backfill scheduling MUST continue to use atomicState above.
export async function atomicObservation(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(value) + '\n');
    await handle.close(); handle = null;
    await rename(temporary, file);
  } finally {
    if (handle) await handle.close();
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function readCheckpoint(file) {
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new Error('Identity checkpoint is unreadable; refusing to reset progress', { cause: error }); }
  if (state?.version !== 1) throw new Error('Unsupported identity checkpoint version');
  state.completed_until = utcTime(state.completed_until, 'checkpoint completed_until');
  return state;
}

export function rangePlan(completedUntil, { now = Date.now(), sinceMinutes = 30, overlapMinutes = 30, chunkMinutes = 30, graceSeconds = 120 } = {}) {
  for (const [name, value] of Object.entries({ sinceMinutes, overlapMinutes, chunkMinutes, graceSeconds })) {
    if (!Number.isSafeInteger(value) || value < 0 || (name !== 'graceSeconds' && value === 0)) throw new Error(`Invalid ${name}`);
  }
  const target = Math.floor((now - graceSeconds * 1000) / 1000) * 1000;
  const cursor = completedUntil ? Date.parse(utcTime(completedUntil)) : target - sinceMinutes * 60000;
  if (cursor > now) throw new Error('Identity checkpoint is in the future; refusing to skip data');
  if (cursor >= target) return { target, cursor, start: null, end: null };
  // Overlap preserves the previous 30-minute allowance for late DB ingestion.
  // The nightly history pass remains the safety sweep for older late replay.
  return { target, cursor, start: cursor - overlapMinutes * 60000, end: Math.min(target, cursor + chunkMinutes * 60000) };
}

export async function runCheckpointed({ file, runRange, now = () => Date.now(), sinceMinutes = 30, maxWindows = 12, budgetMs = 240000, requireExisting = false, onWindow = async () => {} }) {
  if (!Number.isSafeInteger(maxWindows) || maxWindows < 1 || !Number.isFinite(budgetMs) || budgetMs < 0) throw new Error('Invalid checkpoint run budget');
  let state = await readCheckpoint(file);
  if (requireExisting && !state) throw new Error('Identity checkpoint is missing; initialize an explicit recovery boundary instead of resetting progress');
  const started = now(), targetNow = started;
  let windows = 0, errorResults = 0;
  while (windows < maxWindows && (windows === 0 || now() - started < budgetMs)) {
    const plan = rangePlan(state?.completed_until, { now: targetNow, sinceMinutes });
    if (plan.start === null) break;
    const range = { start: new Date(plan.start).toISOString(), end: new Date(plan.end).toISOString() };
    const stats = await runRange(range);
    if (Number(stats.invalid || 0) || Number(stats.inserted || 0) + Number(stats.skipped || 0) !== Number(stats.seen)) {
      throw new Error('Identity window has unacknowledged/invalid results; checkpoint not advanced');
    }
    // A persisted semantic error is a known result, not an unacknowledged write.
    // Preserve the normal history retry and do not let one bad match starve later windows.
    errorResults += Number(stats.errors || 0);
    const next = { version: 1, completed_until: range.end, updated_at: new Date(now()).toISOString(), last_window: { ...range, stats } };
    await atomicState(file, next);
    state = next; windows++;
    await onWindow(state);
  }
  const remaining = rangePlan(state?.completed_until, { now: targetNow, sinceMinutes });
  return { windows, error_results: errorResults, completed_until: state?.completed_until || null, target_until: new Date(remaining.target).toISOString(), caught_up: remaining.start === null };
}
