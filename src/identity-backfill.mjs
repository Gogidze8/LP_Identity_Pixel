import { readFile } from 'node:fs/promises';
import { atomicState, utcTime } from './identity-checkpoint.mjs';

const COUNTERS = ['seen', 'invalid', 'skipped', 'processed', 'inserted', 'success', 'notFound', 'errors'];
const KEY = /^[0-9a-f]{64}$/;

export async function readBackfill(file) {
  let value;
  try { value = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Backfill state is unreadable; refusing to discard acknowledged progress', { cause: error });
  }
  if (value.version !== 1 || !['running', 'complete'].includes(value.status)
      || !['observations', 'results'].includes(value.source) || typeof value.cycle !== 'string'
      || typeof value.revision !== 'string' || typeof value.cursor !== 'string' || (value.cursor && !KEY.test(value.cursor))
      || !Number.isSafeInteger(value.page_size) || value.page_size < 1 || value.page_size > 10000
      || !Number.isSafeInteger(value.window_minutes) || value.window_minutes < 1
      || !Number.isSafeInteger(value.pages) || value.pages < 0
      || typeof value.refresh !== 'boolean' || typeof value.refresh_unmatched !== 'boolean'
      || !value.totals || COUNTERS.some(key => !Number.isSafeInteger(value.totals[key]) || value.totals[key] < 0)
      || (value.hash_table && !/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(value.hash_table))) {
    throw new Error('Invalid backfill checkpoint');
  }
  for (const field of ['start', 'end', 'window_start', 'window_end']) value[field] = utcTime(value[field], `backfill ${field}`);
  if (Date.parse(value.start) > Date.parse(value.end) || Date.parse(value.window_start) < Date.parse(value.start)
      || Date.parse(value.window_end) > Date.parse(value.end) || Date.parse(value.window_start) > Date.parse(value.window_end)) {
    throw new Error('Invalid backfill checkpoint bounds');
  }
  return value;
}

// One page is consumed fully before resolving it. Only acknowledged pages move
// the durable cursor. The incremental checkpoint is never read or changed here.
export async function runBackfill({ file, cycle, revision, source = 'observations', start, end,
  discoverStart, runPage, pageSize = 5000, windowMinutes = 1440, budgetMs = 90000,
  refresh = false, refreshUnmatched = false, hashTable = '', now = () => Date.now(), onPage = async () => {} }) {
  if (!file || !cycle || cycle.length > 200 || !['observations', 'results'].includes(source)
      || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 10000
      || !Number.isSafeInteger(windowMinutes) || windowMinutes < 1
      || !Number.isFinite(budgetMs) || budgetMs < 0) throw new Error('Invalid backfill configuration');
  let state = await readBackfill(file);
  const started = now();
  if (!state || state.cycle !== cycle || state.revision !== revision) {
    if (state?.status === 'running' && state.revision === revision) {
      throw new Error('A different backfill cycle is unfinished; resume it before starting another');
    }
    const upper = utcTime(end || new Date(Math.floor((started - 120000) / 1000) * 1000).toISOString());
    const lower = utcTime(start || await discoverStart(upper) || upper);
    if (Date.parse(lower) > Date.parse(upper)) throw new Error('Backfill start exceeds end');
    const previous = state ? { cycle: state.cycle, revision: state.revision, status: state.status,
      start: state.start, end: state.end, window_start: state.window_start, cursor: state.cursor, totals: state.totals } : undefined;
    state = { version: 1, cycle, revision, source, start: lower, end: upper, window_start: lower,
      window_end: source === 'results' ? upper : new Date(Math.min(Date.parse(upper), Date.parse(lower) + windowMinutes * 60000)).toISOString(),
      cursor: '', page_size: pageSize, window_minutes: windowMinutes, refresh, refresh_unmatched: refreshUnmatched, hash_table: hashTable,
      status: lower === upper ? 'complete' : 'running', pages: 0, totals: Object.fromEntries(COUNTERS.map(key => [key, 0])),
      started_at: new Date(started).toISOString(), previous };
    await atomicState(file, state);
  } else {
    if (state.source !== source || (state.hash_table || '') !== hashTable || state.refresh !== refresh || state.refresh_unmatched !== refreshUnmatched
        || (start && utcTime(start) !== state.start) || (end && utcTime(end) !== state.end)) {
      throw new Error('Backfill options changed during a cycle; refusing to skip or reset progress');
    }
  }
  let pages = 0;
  while (state.status !== 'complete' && (pages === 0 || now() - started < budgetMs)) {
    const stats = await runPage({ start: state.window_start, end: state.window_end,
      limit: state.page_size, backfillCursor: state.cursor, backfillSource: source,
      bufferCandidates: true, backfillHashTable: state.hash_table, refresh: state.refresh, refreshUnmatched: state.refresh_unmatched });
    const seen = Number(stats.seen);
    if (!Number.isSafeInteger(seen) || seen < 0 || seen > state.page_size || Number(stats.invalid || 0)
        || Number(stats.inserted || 0) + Number(stats.skipped || 0) !== seen) {
      throw new Error('Backfill page has unacknowledged/invalid results; cursor not advanced');
    }
    if (seen && (!KEY.test(stats.last_candidate_key || '') || stats.last_candidate_key <= state.cursor)) {
      throw new Error('Backfill page cursor did not advance');
    }
    let next = { ...state, pages: state.pages + 1, updated_at: new Date(now()).toISOString(),
      last_page: { start: state.window_start, end: state.window_end, stats },
      totals: Object.fromEntries(COUNTERS.map(key => [key, Number(state.totals[key] || 0) + Number(stats[key] || 0)])) };
    if (seen === state.page_size) next.cursor = stats.last_candidate_key;
    else if (state.window_end === state.end) {
      next.status = 'complete'; next.completed_at = new Date(now()).toISOString(); next.cursor = '';
    } else {
      next.window_start = state.window_end;
      next.window_end = new Date(Math.min(Date.parse(state.end), Date.parse(state.window_end) + state.window_minutes * 60000)).toISOString();
      next.cursor = '';
    }
    await atomicState(file, next); state = next; pages++;
    await onPage(state);
  }
  return { complete: state.status === 'complete', cycle: state.cycle, source: state.source,
    pages, total_pages: state.pages, start: state.start, end: state.end,
    completed_until: state.status === 'complete' ? state.end : state.window_start,
    totals: state.totals };
}
