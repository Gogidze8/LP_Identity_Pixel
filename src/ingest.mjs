import { appendFile, chmod, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { rawRow, organizedRow, payloadRow } from './transform.mjs';

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLAGS = ['raw_done', 'organized_done', 'payload_done'];
const EMPTY_STATUS = { raw_done: 0, organized_done: 0, payload_done: 0 };
const complete = (status) => FLAGS.every((flag) => status[flag]);
const REQUEST_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PREFETCH_IDS = 2000;
const sqlString = (value) => `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

// This is deliberately independent of total ingest_status table size.
export function statusQuery(requestIds) {
  if (!requestIds.length || requestIds.length > 500) throw new Error('status lookup needs 1–500 request IDs');
  return statusSql(requestIds, 500);
}

function statusSql(requestIds, maxRows) {
  return `SELECT request_id, max(raw_done) AS raw_done, max(organized_done) AS organized_done, max(payload_done) AS payload_done FROM pixel_identity.ingest_status WHERE request_id IN (${requestIds.map(sqlString).join(',')}) GROUP BY request_id SETTINGS max_execution_time=30, max_result_rows=${maxRows}, max_result_bytes=2097152, result_overflow_mode='throw' FORMAT JSONEachRow`;
}

async function boundedText(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error(`ClickHouse response exceeds ${maxBytes} bytes`);
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createClickHouseClient({ url = process.env.CH_HTTP_URL || 'http://127.0.0.1:8124', user = process.env.CH_USER || 'default', password = process.env.CH_PASSWORD || '', timeoutMs = 35_000, fetchImpl = fetch } = {}) {
  const headers = { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password };
  async function request(query, body = query) {
    // The abort signal remains active through response-body consumption.
    const response = await fetchImpl(`${url.replace(/\/+$/, '')}/?async_insert=0&wait_end_of_query=1${body === query ? '' : `&query=${encodeURIComponent(query)}`}`, {
      method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await boundedText(response, response.ok ? 2 * 1024 * 1024 : 16 * 1024);
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${text}`);
    return text;
  }
  async function readStatuses(sql) {
    const text = await request(sql);
    return new Map(text.trim() ? text.trim().split('\n').map((line) => { const row = JSON.parse(line); return [row.request_id, row]; }) : []);
  }
  return {
    async statuses(ids) { return readStatuses(statusQuery(ids)); },
    async prefetchStatuses(ids) {
      // UUIDs keep even the largest read below 80 KiB of SQL and 2 MiB of output.
      if (!ids.length || ids.length > MAX_PREFETCH_IDS || ids.some(id => !REQUEST_UUID.test(id))) {
        throw new Error('Invalid status prefetch');
      }
      return readStatuses(statusSql(ids, MAX_PREFETCH_IDS));
    },
    async insert(table, rows) {
      if (!rows.length) return;
      if (!/^pixel_identity\.(raw_requests|organized|payloads|ingest_status)$/.test(table)) throw new Error('unexpected replay table');
      const body = await request(`INSERT INTO ${table} FORMAT JSONEachRow`, rows.map((row) => JSON.stringify(row)).join('\n'));
      // ClickHouse can report a late exception after HTTP 200 headers. A normal
      // synchronous INSERT has an empty response; never turn an error body into
      // a completed status/checkpoint.
      if (body.trim()) throw new Error(`unexpected ClickHouse INSERT response: ${body.slice(0, 1500)}`);
    },
  };
}

const emptyStats = () => ({ records: 0, raw: 0, organized: 0, payloads: 0, skipped: 0, failed_records: 0, transform_errors: 0, insert_errors: 0, status_errors: 0, invalid_lines: 0, files: 0 });
const rowDataError = (error) => /CANNOT_PARSE|TYPE_MISMATCH|INCORRECT_DATA|VALUE_IS_OUT_OF_RANGE|Cannot parse|Cannot read all data|Cannot convert|Code:\s*(6|27|38|41|53|69|72|117|128)\b/i.test(error.message);

// Only fully completed 111 status rows are ever written. With both new writers
// following that rule, concurrent live/replay writes cannot erase success flags.
// Partial writes remain retryable in JSONL; ReplacingMergeTree absorbs replay.
export async function replayBatch(records, { client, backfillPayloads = false, transforms = { rawRow, organizedRow, payloadRow }, onFailure = async () => {} } = {}) {
  const stats = emptyStats();
  const unique = [...new Map(records.map((record) => [record.request_id, record])).values()];
  if (!unique.length) return { stats, complete: true, failedIds: [] };
  const known = await client.statuses(unique.map((record) => record.request_id));
  const states = new Map();
  const errors = new Map();
  const outputs = { raw_done: [], organized_done: [], payload_done: [] };
  const tables = { raw_done: 'pixel_identity.raw_requests', organized_done: 'pixel_identity.organized', payload_done: 'pixel_identity.payloads' };
  const counts = { raw_done: 'raw', organized_done: 'organized', payload_done: 'payloads' };
  const fail = async (id, reason) => {
    errors.set(id, reason);
    try { await onFailure({ request_id: id, reason: reason.slice(0, 500), at: new Date().toISOString() }); }
    catch (error) { process.stderr.write(`ingest failure-log write failed: ${error.message}\n`); }
  };
  for (const record of unique) {
    stats.records++;
    const state = { ...EMPTY_STATUS, ...known.get(record.request_id) };
    if (backfillPayloads) state.payload_done = 0;
    if (complete(state)) { stats.skipped++; continue; }
    states.set(record.request_id, state);
    for (const [flag, name] of [['raw_done', 'rawRow'], ['organized_done', 'organizedRow'], ['payload_done', 'payloadRow']]) {
      if (state[flag]) continue;
      try {
        const output = transforms[name](record);
        const rows = output == null ? [] : Array.isArray(output) ? output : [output];
        if (!rows.length) state[flag] = 1;
        else outputs[flag].push({ id: record.request_id, rows });
      } catch (error) {
        stats.transform_errors++;
        await fail(record.request_id, `${name}: ${error.message}`);
      }
    }
  }
  async function insertGroups(flag, groups) {
    if (!groups.length) return;
    const rows = groups.flatMap((group) => group.rows);
    let error;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await client.insert(tables[flag], rows);
        stats[counts[flag]] += rows.length;
        for (const group of groups) states.get(group.id)[flag] = 1;
        return;
      } catch (caught) {
        error = caught;
        // Invalid rows cannot improve by retrying the identical batch.
        if (rowDataError(error)) break;
      }
    }
    // Isolate malformed rows only; a database outage must not trigger a storm
    // of single-row queries. Groups keep all organized hashes for an ID together.
    if (groups.length > 1 && rowDataError(error)) {
      const middle = Math.ceil(groups.length / 2);
      await insertGroups(flag, groups.slice(0, middle));
      await insertGroups(flag, groups.slice(middle));
      return;
    }
    stats.insert_errors += groups.length;
    for (const group of groups) await fail(group.id, `${tables[flag]}: ${error.message}`);
  }
  for (const flag of FLAGS) await insertGroups(flag, outputs[flag]);
  const now = new Date();
  const completed = [...states.entries()].filter(([, state]) => complete(state)).map(([id]) => ({
    request_id: id, raw_done: 1, organized_done: 1, payload_done: 1,
    attempt_count: 0, last_error: '', updated_at: now.toISOString().slice(0, 19).replace('T', ' '), ver: now.getTime(),
  }));
  if (completed.length) {
    try { await client.insert('pixel_identity.ingest_status', completed); }
    catch (error) {
      stats.status_errors++;
      for (const row of completed) await fail(row.request_id, `ingest_status: ${error.message}`);
    }
  }
  stats.failed_records = errors.size;
  return { stats, complete: stats.failed_records === 0, failedIds: [...errors.keys()] };
}

// Read complete lines only, at a byte offset and at a snapshot of the file end.
// A partial trailing append is retried on the next run, never checkpointed away.
export async function* completeLines(filename, start = 0, endExclusive = Infinity) {
  if (endExclusive <= start) return;
  const stream = createReadStream(filename, { start, ...(Number.isFinite(endExclusive) ? { end: endExclusive - 1 } : {}), highWaterMark: 64 * 1024 });
  let pending = Buffer.alloc(0);
  let offset = start;
  try {
    for await (const chunk of stream) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let begin = 0;
      let newline;
      while ((newline = pending.indexOf(10, begin)) !== -1) {
        const bytes = newline + 1 - begin;
        if (bytes > 16 * 1024 * 1024) throw new Error(`JSONL line exceeds 16 MiB: ${path.basename(filename)}`);
        yield { line: pending.subarray(begin, newline).toString('utf8').replace(/\r$/, ''), start: offset, end: offset + bytes };
        offset += bytes;
        begin = newline + 1;
      }
      pending = pending.subarray(begin);
      if (pending.length > 16 * 1024 * 1024) throw new Error(`JSONL line exceeds 16 MiB: ${path.basename(filename)}`);
    }
  } finally {
    stream.destroy();
  }
}

export function parseArgs(argv = [], env = process.env) {
  const options = { logDir: env.INGEST_LOG_DIR || path.join(PROJECT_DIR, 'logs'), dlqDir: env.INGEST_DLQ_DIR || path.join(PROJECT_DIR, 'logs'), allHistory: false, sinceMinutes: 1440, files: [], checkpoint: null, maxRecords: 50_000, maxSeconds: 180, batchSize: 500, batchBytes: 16 * 1024 * 1024, backfillPayloads: env.INGEST_BACKFILL_PAYLOADS === '1' };
  options.prefetchStatuses = env.INGEST_STATUS_PREFETCH === '1';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all-history') { options.allHistory = true; options.sinceMinutes = null; }
    else if (arg === '--help') options.help = true;
    else {
      const value = argv[++i];
      if (value == null || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      if (arg === '--file') options.files.push(path.resolve(value));
      else if (arg === '--log-dir') options.logDir = path.resolve(value);
      else if (arg === '--checkpoint') options.checkpoint = path.resolve(value);
      else if (['--since-minutes', '--max-records', '--max-seconds', '--batch-size'].includes(arg)) {
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${arg} must be a positive integer`);
        const key = { '--since-minutes': 'sinceMinutes', '--max-records': 'maxRecords', '--max-seconds': 'maxSeconds', '--batch-size': 'batchSize' }[arg];
        options[key] = number;
        if (arg === '--since-minutes') options.allHistory = false;
      } else throw new Error(`unknown option ${arg}`);
    }
  }
  if (options.batchSize > 500) throw new Error('--batch-size cannot exceed 500');
  // A filtered run must not move a history checkpoint over unselected records.
  if (options.checkpoint && (!options.allHistory || options.files.length || options.backfillPayloads)) throw new Error('--checkpoint requires unfiltered --all-history (no --file or payload backfill)');
  return options;
}

function mergeRanges(ranges) {
  const merged = [];
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  if (merged.length <= 1024) return merged;
  // Cap checkpoint fragmentation per file. Broader ranges may include already
  // completed lines; their 111 statuses make those extra reads safe to skip.
  const compact = [];
  const groupSize = Math.ceil(merged.length / 1024);
  for (let i = 0; i < merged.length; i += groupSize) compact.push({ start: merged[i].start, end: merged[Math.min(merged.length - 1, i + groupSize - 1)].end });
  return compact;
}

function replacePending(pending, start, end, failed) {
  const retained = [];
  for (const range of pending) {
    if (range.end <= start || range.start >= end) retained.push(range);
    else {
      if (range.start < start) retained.push({ start: range.start, end: start });
      if (range.end > end) retained.push({ start: end, end: range.end });
    }
  }
  return mergeRanges([...retained, ...failed]);
}

export async function runIngest(options, { client = createClickHouseClient(), now = () => Date.now(), onFailure, persistCheckpoint } = {}) {
  const stats = emptyStats();
  const started = now();
  const since = options.allHistory ? -Infinity : started - options.sinceMinutes * 60_000;
  const checkpoint = options.checkpoint ? JSON.parse(await readFile(options.checkpoint, 'utf8').catch((error) => { if (error.code === 'ENOENT') return '{"version":1,"files":{}}'; throw error; })) : { version: 1, files: {} };
  if (checkpoint.version !== 1 || !checkpoint.files || typeof checkpoint.files !== 'object') throw new Error('invalid ingest checkpoint');
  async function saveCheckpoint() {
    if (!options.checkpoint) return;
    if (persistCheckpoint) return persistCheckpoint(options.checkpoint, checkpoint);
    const dir = path.dirname(options.checkpoint);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temporary = `${options.checkpoint}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(checkpoint), { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, options.checkpoint);
  }
  const logFailure = onFailure || (async (entry) => {
    await mkdir(options.dlqDir, { recursive: true, mode: 0o700 });
    const filename = path.join(options.dlqDir, `dlq-${new Date().toISOString().slice(0, 10)}.jsonl`);
    await appendFile(filename, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  });
  const paths = options.files.length ? options.files : (await readdir(options.logDir)).filter((name) => /^requests-.*\.jsonl$/.test(name)).map((name) => path.join(options.logDir, name));
  const files = [];
  // Only file metadata is read here; log bodies are streamed below.
  for (const filename of paths) {
    const info = await stat(filename);
    if (options.files.length || info.mtimeMs >= since) files.push({ filename, info });
  }
  files.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || b.filename.localeCompare(a.filename));
  for (const file of files) {
    file.key = path.resolve(file.filename);
    const previous = checkpoint.files[file.key];
    const reusable = previous && previous.ino === file.info.ino && previous.dev === file.info.dev && Number.isSafeInteger(previous.offset) && previous.offset >= 0 && previous.offset <= file.info.size;
    file.state = reusable ? { ...previous, pending: previous.pending || [] } : { offset: 0, ino: file.info.ino, dev: file.info.dev, pending: [] };
    if (!Array.isArray(file.state.pending) || file.state.pending.some((range) => !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end <= range.start || range.end > file.state.offset)) throw new Error('invalid pending ingest ranges');
    file.state.pending = mergeRanges(file.state.pending);
  }
  let considered = 0;
  let exhausted = false;
  let retried = 0;
  const visited = new Set();
  const withinBudget = () => considered < options.maxRecords && now() - started < options.maxSeconds * 1000;
  const failedLog = async (entry) => {
    try { await logFailure(entry); }
    catch (error) { process.stderr.write(`ingest failure-log write failed: ${error.message}\n`); }
  };
  async function scan(file, start, end, limit, retry = false) {
    if (end <= start || limit <= 0 || !withinBudget()) return;
    visited.add(file.key);
    let batch = [];
    let batchBytes = 0;
    let scanned = 0;
    const prefetch = options.prefetchStatuses && client.prefetchStatuses && !retry
      && options.checkpoint && options.allHistory && !options.backfillPayloads && options.batchSize === 500;
    let queued = [], queuedBytes = 0;
    async function commit(batch, batchClient) {
      const records = batch.filter((entry) => entry.record).map((entry) => entry.record);
      const result = await replayBatch(records, { client: batchClient, backfillPayloads: options.backfillPayloads, onFailure: failedLog });
      for (const [field, value] of Object.entries(result.stats)) stats[field] += value;
      const failedIds = new Set(result.failedIds);
      const failed = [];
      for (const entry of batch) {
        if (entry.invalid) {
          stats.invalid_lines++;
          await failedLog({ file: path.basename(file.filename), offset: entry.start, reason: entry.invalid, at: new Date().toISOString() });
        }
        if (entry.invalid || (entry.record && failedIds.has(entry.record.request_id))) failed.push({ start: entry.start, end: entry.end });
      }
      if (options.checkpoint) {
        // The forward cursor and unresolved holes are one atomic checkpoint.
        // A failed save leaves the previous on-disk cursor/ranges replayable.
        const first = batch[0].start, last = batch.at(-1).end;
        file.state = { ...file.state, offset: Math.max(file.state.offset, last), pending: replacePending(file.state.pending, first, last, failed), ...(retry ? { retry_offset: last } : {}) };
        checkpoint.files[file.key] = file.state;
        if (retry) checkpoint.retry_after = file.key;
        await saveCheckpoint();
      }
    }
    async function drain() {
      if (!queued.length) return;
      let known;
      // Share one exact status read only. Inserts, errors, pending ranges and
      // checkpoints stay ordered in their original 500-record batches. Repeated
      // IDs require a new read after the previous batch's acknowledgement.
      if (prefetch && queued.length > 1) {
        const ids = queued.flatMap(group => group.filter(e => e.record).map(e => e.record.request_id));
        if (ids.length > 500 && ids.every(id => REQUEST_UUID.test(id)) && new Set(ids).size === ids.length) {
          known = await client.prefetchStatuses(ids);
        }
      }
      for (const [index, group] of queued.entries()) {
        let batchClient = client;
        if (known) {
          // A live insert can finish while an earlier batch is committing.
          // Recheck incomplete live IDs at the original batch boundary. Blocked
          // probes are journal-only and have no concurrent live DB writer.
          if (index > 0) {
            const missing = group.filter(({ record }) => record && record.event !== 'bot_blocked'
              && !complete(known.get(record.request_id) || EMPTY_STATUS)).map(e => e.record.request_id);
            if (missing.length) {
              for (const [id, status] of await client.statuses(missing)) known.set(id, status);
            }
          }
          batchClient = { statuses: async () => known, insert: (...args) => client.insert(...args) };
        }
        await commit(group, batchClient);
        if (prefetch && now() - started >= options.maxSeconds * 1000) { exhausted = true; break; }
      }
      queued = [];
      queuedBytes = 0;
    }
    function enqueue() {
      if (batch.length) { queued.push(batch); queuedBytes += batchBytes; }
      batch = []; batchBytes = 0;
    }
    for await (const item of completeLines(file.filename, start, end)) {
      if (scanned >= limit || !withinBudget()) { exhausted = !withinBudget(); break; }
      // Flush before consuming the next record to cap encoded record memory.
      const bytes = item.end - item.start;
      if (batch.length >= options.batchSize || (batch.length && batchBytes + bytes > options.batchBytes)) enqueue();
      if (queued.length && (!prefetch || queued.length * options.batchSize >= MAX_PREFETCH_IDS
          || queuedBytes + batchBytes + bytes > options.batchBytes)) await drain();
      if (exhausted) return;
      considered++;
      scanned++;
      if (retry) retried++;
      const entry = { start: item.start, end: item.end };
      batch.push(entry);
      batchBytes += item.end - item.start;
      if (!item.line.trim()) continue;
      let record;
      try { record = JSON.parse(item.line); }
      catch {
        entry.invalid = 'invalid JSON line';
        continue;
      }
      if (typeof record?.request_id !== 'string' || !record.request_id || record.request_id.length > 1024) {
        entry.invalid = 'invalid request_id';
        continue;
      }
      if (!options.allHistory && !(Date.parse(record.timestamp) >= since)) continue;
      entry.record = record;
    }
    enqueue();
    await drain();
  }
  // Retry only a small share before moving forward, so a permanent bad record
  // cannot consume the whole run and starve later valid records. When forward
  // work is exhausted, all remaining budget is available to older pending work.
  const forwardWork = files.some((file) => file.state.offset < file.info.size);
  const retryBudget = forwardWork ? (options.maxRecords > 1 ? Math.min(1000, Math.max(1, Math.floor(options.maxRecords / 10))) : 0) : options.maxRecords;
  const attempted = new Set();
  async function retryPending(limit) {
    let allowance = limit;
    const previous = files.findIndex((file) => file.key === checkpoint.retry_after);
    const ordered = [...files.slice(previous + 1), ...files.slice(0, previous + 1)];
    for (const file of ordered) {
      // Rotate retry progress too: a permanently bad first line must not starve
      // other failed lines inside the same merged range on subsequent runs.
      const cursor = Number.isSafeInteger(file.state.retry_offset) ? file.state.retry_offset : 0;
      const after = file.state.pending.filter((range) => range.end > cursor).map((range) => ({ start: Math.max(range.start, cursor), end: range.end }));
      const before = file.state.pending.filter((range) => range.start < cursor).map((range) => ({ start: range.start, end: Math.min(range.end, cursor) }));
      for (const range of [...after, ...before]) {
        if (!withinBudget() || allowance <= 0) return;
        const token = `${file.key}:${range.start}:${range.end}`;
        if (attempted.has(token)) continue;
        attempted.add(token);
        const before = considered;
        await scan(file, range.start, range.end, allowance, true);
        allowance -= considered - before;
      }
    }
  }
  await retryPending(retryBudget);
  for (const file of files) {
    if (!withinBudget()) { exhausted = true; break; }
    await scan(file, file.state.offset, file.info.size, options.maxRecords - considered);
  }
  if (withinBudget()) await retryPending(options.maxRecords - considered);
  stats.files = visited.size;
  const pendingRanges = Object.values(checkpoint.files).reduce((total, file) => total + (file.pending?.length || 0), 0);
  const pendingBytes = Object.values(checkpoint.files).reduce((total, file) => total + (file.pending || []).reduce((sum, range) => sum + range.end - range.start, 0), 0);
  return { ...stats, considered, retried, pending_ranges: pendingRanges, pending_bytes: pendingBytes, budget_exhausted: exhausted, elapsed_seconds: (now() - started) / 1000, checkpoint: options.checkpoint, success: stats.failed_records === 0 && stats.invalid_lines === 0 && pendingRanges === 0 };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write('Usage: node src/ingest.mjs [--since-minutes N | --all-history] [--file PATH] [--checkpoint PATH] [--max-records N] [--max-seconds N] [--batch-size N]\nDefault: previous 24h, <=50,000 lines / 180s, no checkpoint. Scheduled wrapper uses newest-first complete history with byte checkpoints. Filtered verification runs cannot update history checkpoints. An incomplete trailing line waits until the next run.\n');
    return;
  }
  const result = await runIngest(options);
  process.stdout.write(`ingest done: ${JSON.stringify(result)}\n`);
  if (!result.success) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
}
