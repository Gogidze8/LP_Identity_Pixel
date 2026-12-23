import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { formSettings, loadFormSettings } from './form-settings.mjs';
import { pathToFileURL } from 'node:url';
import { atomicObservation, atomicState, readCheckpoint } from './identity-checkpoint.mjs';
import { createFormPublisher, publicationTime } from './identity-change-feed.mjs';
import { readConfig } from './identity-enrich.mjs';
import { decideVisit, digest, eligibleObservation, formProfile, isPage, pageKey, validateObservation, VISIT_MS } from './form-identity.mjs';
import { formStore } from './form-identity-store.mjs';

const offered = /^([0-9a-f]{64})\.json$/;
const staged = /^(\d{13})\.(\d{13})\.([0-9a-f]{64})\.pending$/;
const timestamp = value => new Date(value).toISOString().slice(0, 23).replace('T', ' ');
const page = ({ source_pixel_id, pppid }) => ({ source_pixel_id, pppid });
const uniqueKeys = rows => [...new Map(rows.filter(isPage).map(row => [pageKey(row), page(row)])).values()];
const cursorOf = ({ micros, id }) => ({ micros, id });
const formId = form => digest('ip_form\0' + form.source_pixel_id + '\0' + form.pppid);
const before = (a, b) => BigInt(a.micros) < BigInt(b.micros) || (a.micros === b.micros && a.id < b.id);
const grouped = rows => {
  const groups = new Map();
  for (const row of rows) {
    const key = pageKey(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
};

async function privateFile(file, checksum) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 2 * 1024 * 1024) {
      throw new Error('Unsafe form handoff file');
    }
    const body = await handle.readFile();
    if (checksum && digest(body) !== checksum) throw new Error('Damaged form handoff');
    const data = JSON.parse(body);
    if (data.version !== 1) throw new Error('Unsupported form handoff');
    if (!checksum) {
      if (!Number.isSafeInteger(data.through_ms) || data.through_ms < 0) throw new Error('Invalid export watermark');
      return data.through_ms;
    }
    if (!Array.isArray(data.rows) || !data.rows.length || data.rows.length > 500) throw new Error('Invalid form batch');
    return data.rows.map(validateObservation);
  } finally { await handle.close(); }
}

async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

// Replay runs independently of enrichment. An advanced resolver clock cannot
// establish that there were no provider hits while replay was behind. Find the
// last contiguous acknowledged journal record, ignoring only partial appends.
export async function replayThrough(logDir) {
  const replay = JSON.parse(await readFile(path.join(logDir, 'ingest-checkpoint.json'), 'utf8'));
  if (replay.version !== 1 || !replay.files) throw new Error('Invalid capture replay state');
  const names = (await readdir(logDir)).filter(name => /^requests-.*\.jsonl$/.test(name)).sort();
  let latest;
  for (const name of names) {
    const file = path.join(logDir, name);
    const entry = replay.files[file];
    if (!entry) break;
    const info = await lstat(file);
    if (!info.isFile() || entry.dev !== info.dev || entry.ino !== info.ino || !Number.isSafeInteger(entry.offset)
      || entry.offset < 0 || entry.offset > info.size || !Array.isArray(entry.pending) || entry.pending.length) {
      throw new Error('Replay has unacknowledged or inconsistent input');
    }
    if (entry.offset) latest = { file, offset: entry.offset };
    const remaining = info.size - entry.offset;
    if (remaining > 0) {
      if (remaining > 65536) break;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const tail = Buffer.alloc(remaining);
        const { bytesRead } = await handle.read(tail, 0, tail.length, entry.offset);
        if (bytesRead !== tail.length || tail.includes(10)) break;
      } finally { await handle.close(); }
    }
  }
  if (!latest) throw new Error('No acknowledged replay horizon');
  const handle = await open(latest.file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    let bytes, index;
    for (let size = 8192; ; size *= 2) {
      bytes = Buffer.alloc(Math.min(latest.offset, size, 16 * 1024 * 1024 + 1));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, latest.offset - bytes.length);
      if (bytesRead !== bytes.length || bytes.at(-1) !== 10) throw new Error('Incomplete replay boundary');
      index = bytes.lastIndexOf(10, bytes.length - 2);
      if (index >= 0 || bytes.length === latest.offset) break;
      if (bytes.length > 16 * 1024 * 1024) throw new Error('Oversized replay record');
    }
    const ms = Date.parse(JSON.parse(bytes.subarray(index + 1)).timestamp);
    if (!Number.isSafeInteger(ms) || ms > Date.now()) throw new Error('Invalid replay time');
    return ms;
  } finally { await handle.close(); }
}

function publication(decision, forms, profiles) {
  const form = decision.form || forms.reduce((a, b) => a.observed_ms < b.observed_ms ? a : b);
  const hash = decision.canonical_sha256;
  const row = {
    source: 'ip_form', source_result_id: formId(form),
    ...page(form), action: decision.action || 'clear', submitted: form.submitted,
    preferred_source_result_id: decision.preferred_source_result_id || null,
    canonical_sha256: hash || null, profile_pid_all: null,
    observed_at: timestamp(form.observed_ms), loader_observed_at: decision.loader_ms ? timestamp(decision.loader_ms) : null,
    payload: {},
  };
  if (row.action === 'identify') {
    Object.assign(row, formProfile(decision, profiles.primary.get(hash), profiles.flat.get(hash), profiles.duplicates.has(hash)));
  }
  row.decision_digest = digest(JSON.stringify(row));
  return row;
}

// Each page is evaluated as a set, never as independent MD5/SHA or individual
// form rows. Late evidence may replace or withdraw just this visit's choice.
export async function resolvePages(keys, { store, cutoff, publish, stats, settings = formSettings() }, incoming = new Map()) {
  if (!keys.length) return;
  const observations = grouped(await store.observations(keys));
  const mature = keys.filter(key => incoming.has(pageKey(key))
    || observations.get(pageKey(key))?.some(row => row.observed_ms <= cutoff));
  // Keep the 200-page database reads bounded. Each group of input files
  // has at most 1,000 distinct pages, with one final choice per page.
  // Provider-only rechecks retain their independent per-slice delivery.
  const heldRows = [], heldEvaluations = [];
  if (incoming.size && mature.length > 1000) throw new Error('Oversized form group');
  for (let offset = 0; offset < mature.length; offset += 200) {
    const slice = mature.slice(offset, offset + 200);
    const events = grouped(await store.events(slice));
    const accepted = [];
    for (const key of slice) {
      const id = pageKey(key);
      const loaderMs = events.get(id)?.find(e => e.event_kind === 'loader')?.received_ms;
      const allowed = row => settings.allows(key.source_pixel_id, loaderMs, row.observed_ms);
      const saved = (observations.get(id) || []).filter(allowed);
      const seen = new Map(saved.map(row => [row.request_id, row]));
      for (const row of incoming.get(id) || []) {
        if (!allowed(row)) {
          stats.skipped_by_policy = (stats.skipped_by_policy || 0) + 1;
          continue;
        }
        if (!eligibleObservation(row, events.get(id) || [])) {
          stats.rejected_events = (stats.rejected_events || 0) + 1;
          continue;
        }
        const previous = seen.get(row.request_id);
        if (previous) {
          if (Object.keys(row).some(name => previous[name] !== row[name])) throw new Error('Contradictory capture replay');
          continue;
        }
        seen.set(row.request_id, row);
        accepted.push(row);
      }
      observations.set(id, [...seen.values()]);
    }
    // Nothing from an unverified, blocked, or unrelated visit is materialized
    // in the identity database. A retry sees the same server request IDs.
    for (let i = 0; i < accepted.length; i += 500) await store.ingest(accepted.slice(i, i + 500));
    const eligible = slice.filter(key => observations.get(pageKey(key)).some(row => row.observed_ms <= cutoff));
    if (!eligible.length) continue;
    const results = grouped(await store.providers(eligible));
    const prior = new Map((await store.prior(eligible)).map(row => [pageKey(row), row]));
    const changes = [], evaluations = [];
    for (const key of eligible) {
      const id = pageKey(key);
      const forms = observations.get(id), providers = results.get(id) || [];
      const decision = decideVisit(forms, events.get(id) || [], providers);
      const outcome = decision.override ? 'override' : decision.action || decision.reason;
      stats[outcome] = (stats[outcome] || 0) + 1;
      const people = new Set(providers.filter(row => row.status === 'success' && /^[a-f0-9]{64}$/.test(row.canonical_sha256))
        .map(row => row.canonical_sha256)).size;
      const submitted = forms.some(row => row.submitted);
      evaluations.push({ source_result_id: formId(key), first_form_at: timestamp(Math.min(...forms.map(row => row.observed_ms))),
        submitted, provider_people: people, outcome });
      if (people > 1) stats.competing_evaluations = (stats.competing_evaluations || 0) + 1;
      if (decision.action) {
        const bucket = outcome + (submitted ? '_submitted' : '_typed');
        stats[bucket] = (stats[bucket] || 0) + 1;
      }
      const previous = prior.get(id);
      if (!decision.action && (!previous || previous.action === 'clear')) continue;
      changes.push({ decision, forms: observations.get(id), previous });
    }
    const hashes = [...new Set(changes.filter(({ decision }) => decision.action === 'identify'
      && (!decision.override || decision.profiles.size))
      .map(item => item.decision.canonical_sha256))];
    const profiles = hashes.length ? await store.profiles(hashes)
      : { primary: new Map(), flat: new Map(), duplicates: new Set() };
    const rows = [];
    for (const { decision, forms, previous } of changes) {
      const row = publication(decision, forms, profiles);
      if (row.decision_digest !== previous?.decision_digest) rows.push(row);
    }
    if (incoming.size) {
      heldRows.push(...rows);
      heldEvaluations.push(...evaluations);
    } else {
      if (rows.length) await publish(rows);
      await store.recordEvaluations(evaluations);
    }
  }
  // One durable publication for a bounded input group. No file is removed
  // before the result, feed, commit and all evaluations are acknowledged.
  if (heldRows.length) await publish(heldRows);
  if (heldEvaluations.length) await store.recordEvaluations(heldEvaluations);
}

async function readCursor(file, store, frontier, revision) {
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if ((await store.pageSlice(null, 1)).length) throw new Error('Missing form cursor on non-empty dataset');
    state = { version: 1, provider: frontier, revision, refresh: null };
    await atomicState(file, state);
  }
  if (state.version !== 1 || !/^[0-9]{1,19}$/.test(state.provider?.micros) || !/^[0-9a-f]{64}$/.test(state.provider?.id)
    || before(frontier, state.provider) || (state.refresh?.after && !isPage(state.refresh.after))) {
    throw new Error('Inconsistent form cursor');
  }
  return state;
}

export async function runForms({ inbox, stateDir, store, completedMs, revision, fast = false, now = Date.now, budgetMs = 45000, settings = formSettings() }) {
  const deadline = now() + budgetMs;
  const info = await lstat(inbox);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)
    || !Number.isSafeInteger(completedMs) || completedMs > now() || !/^[0-9a-f]{64}$/.test(revision)) {
    throw new Error('Invalid form scheduler configuration');
  }
  const publisher = createFormPublisher({ directory: path.join(stateDir, 'form-change-outbox'), query: store.query });
  let version = await publisher.initialize();
  const cursorFile = path.join(stateDir, 'form-provider-cursor.json');
  const frontier = await store.providerFrontier();
  const state = await readCursor(cursorFile, store, frontier, revision);
  const through = await privateFile(path.join(inbox, 'through.json'));
  const cutoff = Math.min(through, completedMs, now()) - VISIT_MS;
  const stats = { staged: 0, acknowledged: 0, published: 0, through_ms: through,
    completed_ms: completedMs, settled_through_ms: cutoff, provider_changes: 0 };
  const publish = async rows => {
    const clock = BigInt(now()) * 1000n;
    if (version < clock) version = clock;
    for (const row of rows) {
      row.result_version = String(++version);
      row.emitted_at = publicationTime(version);
    }
    const started = now();
    await publisher.publish(rows);
    stats.publication_ms = (stats.publication_ms || 0) + now() - started;
    stats.publications = (stats.publications || 0) + 1;
    stats.published += rows.length;
    for (const row of rows) {
      const name = row.payload.form_override ? 'published_override' : 'published_' + row.action;
      stats[name] = (stats[name] || 0) + 1;
      if (row.payload.form_override && row.profile_pid_all) {
        stats.published_override_profile = (stats.published_override_profile || 0) + 1;
      }
    }
  };
  // The initial decision may use fully replayed inputs immediately.
  // Keep the original watermark and files for the later settlement pass.
  const horizon=fast ? cutoff+VISIT_MS : cutoff;
  stats.form_disabled_pixels = settings.disabled;
  const context = { store, cutoff:horizon, publish, stats, settings };
  // Read the watermark before listing files. Keep the original private bytes
  // until both input streams have passed the full page window.
  const names = await readdir(inbox);
  if (names.some(name => name !== 'through.json' && !name.endsWith('.tmp') && !offered.test(name) && !staged.test(name))) {
    throw new Error('Unexpected handoff file');
  }
  for (const name of names.filter(name => offered.test(name))) {
    if (now() >= deadline || stats.staged >= 256) return { ...stats, backlog: true, staging: true };
    const file = path.join(inbox, name);
    const checksum = offered.exec(name)[1];
    const rows = await privateFile(file, checksum);
    const times = rows.map(row => row.observed_ms);
    await rename(file, path.join(inbox, Math.max(...times) + '.' + Math.min(...times) + '.' + checksum + '.pending'));
    await syncDirectory(inbox);
    stats.staged++;
  }
  const pending = (await readdir(inbox)).filter(name => staged.test(name)).sort().map(name => {
    const [, latest, earliest, checksum] = staged.exec(name);
    return { file: path.join(inbox, name), latest: Number(latest), earliest: Number(earliest), checksum };
  });
  const previewed=new Set(fast ? state.previews||[] : []);
  const mature=pending.filter(item=>item.latest<=cutoff);
  const recent=pending.filter(item=>item.latest>cutoff && item.latest<=horizon && !previewed.has(item.checksum));
  const ready=[...mature,...recent];
  const completed = new Set();
  async function processBatch(first) {
    const read = async item => {
      const rows = await privateFile(item.file, item.checksum);
      const times = rows.map(row => row.observed_ms);
      if (item.latest !== Math.max(...times) || item.earliest !== Math.min(...times)) throw new Error('Incorrect pending batch time');
      return rows;
    };
    const due = [first], rows = await read(first);
    let keys = uniqueKeys(rows);
    // Amortize the shared-volume outbox sync during a backfill. Keep a
    // short final slot to one file and leave unselected files untouched.
    while (ready.length && due.length < 4 && due.length + stats.acknowledged < 32 && deadline - now() > 15000) {
      const more = await read(ready[0]);
      const combined = uniqueKeys([...keys, ...more]);
      if (combined.length > 1000) break;
      due.push(ready.shift());
      rows.push(...more);
      keys = combined;
    }
    const selected = new Set(keys.map(pageKey));
    const neighbors = rows.slice();
    for (const item of pending) {
      if (completed.has(item) || due.includes(item) || !due.some(d =>
        item.earliest <= d.latest + VISIT_MS && item.latest >= d.earliest - VISIT_MS)) continue;
      // A later submission can win over an earlier typed email. Keep the
      // neighboring file pending for its other, younger pages.
      for (const row of await read(item)) if (selected.has(pageKey(row))) neighbors.push(row);
    }
    await resolvePages(keys, context, grouped(neighbors));
    for (const item of due) {
      if (item.latest>cutoff) {
        previewed.add(item.checksum);
        stats.previewed=(stats.previewed||0)+1;
        continue;
      }
      await unlink(item.file);
      await syncDirectory(inbox);
      completed.add(item);
      stats.acknowledged++;
    }
    stats.input_events = (stats.input_events || 0) + rows.length;
  }
  // Give the newest ready batch a slot alongside older work. A
  // later batch also reads its older neighbors before applying any choice.
  if (ready.length && now() < deadline) await processBatch(ready.pop());
  // New provider successes, withdrawals and corrections can invalidate a former
  // choice even when no new form arrived. Never move the original feed cursor.
  let cursorChanged=false;
  if (now() < deadline && before(state.provider, frontier)) {
    const changes = await store.providerChanges(state.provider, frontier);
    const last = changes.at(-1);
    if (!last || !before(state.provider, last) || before(frontier, last)) throw new Error('Missing provider changes');
    await resolvePages(uniqueKeys(changes), context);
    state.provider = cursorOf(last);
    stats.provider_changes = changes.length;
    cursorChanged=true;
  }
  // Work from the oldest remaining batch within the existing worker slot.
  while (ready.length && now() < deadline && stats.acknowledged < 32) await processBatch(ready.shift());
  // New reference releases revisit email-only leads in bounded slices, with
  // the same stable visit key and the same conflict rules as first resolution.
  if (now() < deadline && state.revision !== revision) {
    const after = state.refresh?.revision === revision ? state.refresh.after : null;
    const slice = await store.pageSlice(after, 100);
    await resolvePages(slice, context);
    state.refresh = slice.length === 100 ? { revision, after: slice.at(-1) } : null;
    if (!state.refresh) state.revision = revision;
    cursorChanged=true;
    stats.rechecked = slice.length;
  }
  if (fast) {
    const previews=[];
    let throughMs=horizon;
    for (const item of pending) {
      if (completed.has(item)) continue;
      if (previewed.has(item.checksum)) previews.push(item.checksum);
      else throughMs=Math.min(throughMs,item.earliest-1);
    }
    if (JSON.stringify(previews)!==JSON.stringify(state.previews)) cursorChanged=true;
    state.previews=previews;
    if (!before(state.provider,frontier)) stats.preview_through_ms=throughMs;
  }
  if (cursorChanged) await atomicState(cursorFile,state);
  return { ...stats, backlog: ready.length > 0, ready_batches: ready.length,
    waiting_batches: pending.length - stats.acknowledged - ready.length,
    oldest_ready_ms: ready[0]?.earliest ?? null, provider_lag: before(state.provider, frontier),
    provider_lag_ms: Math.max(0, Math.floor(Number(BigInt(frontier.micros) - BigInt(state.provider.micros)) / 1000)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The worker enters this optional slice with at least 90 seconds remaining.
  // Leave the next provider cycle its slot even when a dependency stalls.
  const started = Date.now();
  let phase = 'configuration';
  const failure = reason => console.error(JSON.stringify({ event: 'identity_form_failure', phase,
    reason, at: new Date().toISOString(), elapsed_ms: Date.now() - started }));
  const timeout = setTimeout(() => {
    failure('timeout');
    process.exit(1);
  }, 75000).unref();
  try {
    const config = readConfig();
    if (!config.changeFeedEnabled) throw new Error('Committed provider feed required');
    phase = 'replay';
    const progress = await readCheckpoint('/app/state/progress.json');
    const horizon = await replayThrough('/app/logs');
    const db = formStore({ ...config, sourceQueryTimeoutMs: 20000, hostQueryTimeoutMs: 20000 });
    const store = Object.fromEntries(Object.entries(db).map(([name, fn]) => [name, async (...args) => {
      phase = name;
      const value = await fn(...args);
      phase = 'handoff';
      return value;
    }]));
    phase = 'handoff';
    const stats = await runForms({ settings:await loadFormSettings(), fast:Boolean(process.env.IDENTITY_PRIMARY_START), inbox: process.env.IDENTITY_FORM_INBOX, stateDir: '/app/state',
      completedMs: Math.min(horizon, Date.parse(progress.completed_until)), revision: config.referenceRevision, store });
    phase = 'health';
    const report = { event: 'identity_form_cycle', at: new Date().toISOString(), ...stats,
      finished_ms: Date.now(), elapsed_ms: Date.now() - started };
    await atomicObservation('/app/state/form-health.json', report);
    console.log(JSON.stringify(report));
  } catch (error) {
    // ClickHouse errors may contain private identifiers or parts of payloads.
    const chCode = /Code: (\d+)\. DB::Exception/.exec(error.message)?.[1];
    failure(chCode ? 'database_' + chCode : ['ENOSPC', 'EACCES', 'ENOENT', 'EIO', 'EROFS'].includes(error.code)
      ? error.code : error.name === 'TimeoutError' ? 'query_timeout' : 'invalid_state_or_dependency');
    process.exitCode = 1;
  } finally { clearTimeout(timeout); }
}
