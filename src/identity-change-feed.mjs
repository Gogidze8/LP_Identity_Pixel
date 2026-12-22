import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { atomicState } from './identity-checkpoint.mjs';

export const RESOLUTION_ALGORITHM_REVISION = 'verified-md5-bridge-and-fallback-v3';
const ID = /^[0-9a-f]{64}$/;
const UTC = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}$/;
const FIELDS = ['source', 'source_result_id', 'source_pixel_id', 'pppid', 'status',
  'canonical_sha256', 'profile_pid_all', 'observed_at', 'loader_observed_at',
  'confidence', 'payload', 'emitted_at', 'result_version'];

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, sorted(value[key])]),
  );
  return value;
}

export function resolutionRevision(snapshotRevision, registry, algorithmRevision = RESOLUTION_ALGORITHM_REVISION) {
  return snapshotRevision ? createHash('sha256').update(JSON.stringify(sorted([
    snapshotRevision, registry, algorithmRevision,
  ]))).digest('hex') : '';
}

function instant(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).replace(' ', 'T');
  const ms = Date.parse(text.endsWith('Z') ? text : text + 'Z');
  if (!Number.isFinite(ms)) throw new Error('Invalid identity result timestamp');
  return new Date(ms).toISOString();
}

// The ClickHouse JSON payload column stores neither null-valued object keys nor
// objects that are empty after that (e.g. static_params.custom = {}); array
// elements, empty arrays and empty strings are kept. Compare a freshly built
// payload in that stored form, or every hydrated prior decision looks changed.
export function storedJsonForm(value) {
  if (Array.isArray(value)) return value.map(storedJsonForm);
  if (!value || typeof value !== 'object') return value;
  const kept = [];
  for (const [key, child] of Object.entries(value)) {
    if (child === null || child === undefined) continue;
    const normalized = storedJsonForm(child);
    if (normalized && typeof normalized === 'object' && !Array.isArray(normalized)
      && !Object.keys(normalized).length) continue;
    kept.push([key, normalized]);
  }
  return Object.fromEntries(kept);
}

/** Publication timestamps, versions and last-check times do not change identity. */
export function resultDecision(row) {
  const payload = storedJsonForm(row.payload ?? (row.payload_json ? JSON.parse(row.payload_json) : {}));
  return createHash('sha256').update(JSON.stringify(sorted({
    source: row.source, source_result_id: row.source_result_id,
    source_pixel_id: row.source_pixel_id, pppid: row.pppid, status: row.status,
    canonical_sha256: row.canonical_sha256 ?? null, profile_pid_all: row.profile_pid_all ?? null,
    observed_at: instant(row.observed_at), loader_observed_at: instant(row.loader_observed_at),
    confidence: row.confidence == null ? null : Number(row.confidence),
    error_code: row.error_code ?? null, error_message: row.error_message ?? null, payload,
  }))).digest('hex');
}

export function changedResults(rows, existing) {
  return rows.filter(row => {
    const previous = existing.get(row.source_result_id);
    return !previous || resultDecision(previous) !== resultDecision(row);
  });
}

export function publicationTime(version) {
  const micros = BigInt(version);
  const time = new Date(Number(micros / 1000n));
  if (Number.isNaN(time.getTime())) throw new Error('Invalid publication version');
  return time.toISOString().slice(0, 19).replace('T', ' ') + '.'
    + (micros % 1000000n).toString().padStart(6, '0');
}

function frontier(rows, source) {
  let last;
  for (const row of rows) {
    if (row.source !== source || !ID.test(row.source_result_id) || !UTC.test(row.emitted_at)
      || !/^[1-9][0-9]{0,19}$/.test(String(row.result_version))
      || publicationTime(row.result_version) !== row.emitted_at) {
      throw new Error('Invalid change-feed publication; refusing to advance frontier');
    }
    if (!last || row.emitted_at > last.emitted_at
      || row.emitted_at === last.emitted_at && row.source_result_id > last.source_result_id) last = row;
  }
  return last;
}

function lines(rows) { return rows.map(row => JSON.stringify(row)).join('\n') + '\n'; }
async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

/**
 * Disk outbox closes the gap between three acknowledged ClickHouse writes.
 * On restart replay it before examining a newer input window. Replays preserve
 * exact versions and publication positions; readers never see uncommitted rows.
 * One externally serialized resolver owns this directory and source frontier.
 */
export function createFeedPublisher(options) {
  return publisher(options, 'rktad', 'pixel.identity_changes_v1', 'pixel.identity_change_commits_v1');
}

// Separate tables, clock, reader cursor and recovery directory. No form event
// is ever published as a provider result or included in its commit frontier.
export function createFormPublisher({ directory, query }) {
  return publisher({ directory, query, resultTable: 'pixel.identity_form_results_v1' },
    'ip_form', 'pixel.identity_form_changes_v1', 'pixel.identity_form_change_commits_v1');
}

export function createReturnPublisher({ directory, query }) {
  return publisher({ directory, query, resultTable: 'pixel.identity_form_return_results_v1' },
    'ip_form_return', 'pixel.identity_form_return_changes_v1', 'pixel.identity_form_return_change_commits_v1');
}

export function createPrimaryPublisher({ directory, query }) {
  return publisher({ directory, query, resultTable: 'pixel.identity_primary_results_v1' },
    'rktad', 'pixel.identity_primary_changes_v1', 'pixel.identity_primary_change_commits_v1');
}

function publisher({ directory, resultTable, query }, source, changes, commitsTable) {
  if (!directory || !/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(resultTable)
    || typeof query !== 'function') throw new Error('Invalid change-feed publisher configuration');
  let committedVersion = 0n;
  let initialized = false;
  let busy = false;

  async function deliver(file, state) {
    if (state?.version !== 1 || !Array.isArray(state.rows) || !state.rows.length
      || state.rows.length > 10000 || state.checksum !== createHash('sha256').update(lines(state.rows)).digest('hex')) {
      throw new Error('Invalid durable identity outbox; refusing to reset it');
    }
    const last = frontier(state.rows, source);
    await query(`INSERT INTO ${resultTable} SETTINGS async_insert=0 FORMAT JSONEachRow`, lines(state.rows));
    const feed = source === 'ip_form' || source === 'ip_form_return' ? state.rows
      : state.rows.map(row => Object.fromEntries(FIELDS.map(key => [key, row[key] ?? null])));
    await query(`INSERT INTO ${changes} SETTINGS async_insert=0 FORMAT JSONEachRow`, lines(feed));
    // The greatest result version is also the greatest publication position.
    await query(`INSERT INTO ${commitsTable} SETTINGS async_insert=0 FORMAT JSONEachRow`, lines([{
      source, committed_emitted_at: last.emitted_at,
      committed_source_result_id: last.source_result_id, version: last.result_version,
    }]));
    committedVersion = committedVersion > BigInt(last.result_version) ? committedVersion : BigInt(last.result_version);
    await unlink(file);
    await syncDirectory(directory);
  }

  return {
    async initialize() {
      if (busy || initialized) throw new Error('Identity publisher already initialized or active');
      busy = true;
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const text = await query(`SELECT version FROM ${commitsTable} FINAL WHERE source='${source}' FORMAT JSONEachRow`);
        const commits = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        if (commits.length !== 1) throw new Error('Change feed has no verified bootstrap frontier');
        committedVersion = BigInt(commits[0].version);
        // Lookup checks can advance beyond the latest changed result. Include
        // their clock after restart/restore so a clock rollback cannot replace
        // a newer graph-cache entry with an older revision. The aggregate
        // projection makes this a tiny read, without FINAL or a payload scan.
        const clocks = changes !== 'pixel.identity_changes_v1' ? commits
          : (await query('SELECT toString(max(version)) AS version FROM pixel.identity_resolution_checks_v1 FORMAT JSONEachRow'))
            .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        if (clocks.length !== 1 || !/^[0-9]{1,20}$/.test(String(clocks[0].version))) {
          throw new Error('Identity lookup clock is unavailable; refusing to reset it');
        }
        if (BigInt(clocks[0].version) > committedVersion) committedVersion = BigInt(clocks[0].version);
        const pending = [];
        for (const name of await readdir(directory)) {
          if (!/^[0-9a-f-]{36}\.json$/.test(name)) {
            if (name.endsWith('.tmp')) continue; // atomicState never publishes an incomplete file.
            throw new Error('Unexpected identity outbox file; operator review required');
          }
          const file = path.join(directory, name);
          const state = JSON.parse(await readFile(file, 'utf8'));
          pending.push({ file, state, first: frontier(state.rows, source)?.emitted_at });
        }
        pending.sort((a, b) => a.first.localeCompare(b.first));
        for (const item of pending) await deliver(item.file, item.state);
        initialized = true;
        return committedVersion;
      } finally { busy = false; }
    },
    async publish(rows) {
      if (!initialized || busy) throw new Error('Identity publisher is not ready or already active');
      if (!Array.isArray(rows) || rows.length > 10000) throw new Error('Invalid identity publication batch size');
      if (!rows.length) return;
      const last = frontier(rows, source);
      if (rows.some(row => BigInt(row.result_version) <= committedVersion)) {
        throw new Error('Identity publication clock regressed behind acknowledged frontier');
      }
      busy = true;
      try {
        const file = path.join(directory, randomUUID() + '.json');
        await atomicState(file, { version: 1, rows, checksum: createHash('sha256').update(lines(rows)).digest('hex') });
        await deliver(file, { version: 1, rows, checksum: createHash('sha256').update(lines(rows)).digest('hex') });
      } catch (error) {
        initialized = false; // Restart/recover durable pending rows before any later publication.
        throw error;
      } finally { busy = false; }
      return last.result_version;
    },
  };
}
