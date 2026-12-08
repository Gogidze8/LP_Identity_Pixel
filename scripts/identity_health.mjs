import { humanEventSQL } from '../src/bot-policy.mjs';
// Read-only source checks; only private operational state is written. No webhook.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicState, readCheckpoint } from '../src/identity-checkpoint.mjs';
import { hostQuery, readConfig } from '../src/identity-enrich.mjs';
import { query, legQuery, windowOptions, interval95 } from './pixel_identification_report.mjs';

// A day of feed publications far above the recent norm means unchanged results
// are being republished (December 2026) or a bulk re-check is burying live traffic.
// The median of the seven prior days tolerates earlier surge days in the baseline.
export function publicationSurge(publications, factor = 3, minimum = 50000) {
  const last = Number(publications?.last_24h), median = Number(publications?.baseline_median);
  return Number.isFinite(last) && Number.isFinite(median) && median > 0 && last > minimum && last > factor * median;
}

export function assessIdentityOperations({ checkpoint, worker, sample, reads, publications, errors = [] }, now = Date.now()) {
  const flags = [...errors];
  if (!checkpoint) flags.push('identity_checkpoint_missing');
  else if (now - Date.parse(checkpoint.completed_until) > 20 * 60000) flags.push('identity_resolution_delayed');
  if (!worker || !Number.isFinite(Date.parse(worker.at)) || now - Date.parse(worker.at) > 15 * 60000) flags.push('identity_worker_stale');
  else if (['failed', 'error_results'].includes(worker.status)) flags.push('identity_worker_failed');
  if (sample?.unresolved > 0) flags.push('identity_unresolved_observations');
  if (sample?.error_results > 0) flags.push('identity_error_results');
  if (Number(reads?.failed || 0) > 0) flags.push('identity_consumer_read_failures');
  if (publicationSurge(publications)) flags.push('identity_publication_surge');
  return [...new Set(flags)];
}

export function assessProviderChanges(current, baseline, minimumStarts = 100) {
  const aggregate = rows => {
    const values = new Map();
    for (const row of rows) {
      if (!['li', 'fxf', 'td'].includes(row.leg)) continue;
      for (const install of ['all', row.install_id].filter(Boolean)) {
        const key = `${install}/${row.leg}`, value = values.get(key) || { installation: install, provider: row.leg, started: 0, ok: 0, err: 0 };
        for (const field of ['started', 'ok', 'err']) value[field] += Number(row[field] || 0);
        values.set(key, value);
      }
    }
    return values;
  };
  const now = aggregate(current), before = aggregate(baseline), flags = [];
  for (const [key, value] of now) {
    const previous = before.get(key);
    if (!previous || Math.min(value.started, previous.started) < minimumStarts) continue;
    const error = value.err / value.started, oldError = previous.err / previous.started;
    const yieldRate = value.ok / value.started, oldYield = previous.ok / previous.started;
    if (error - oldError >= 0.1 - 1e-12 && error >= oldError * 1.5 && interval95(value.err, value.started)[0] > interval95(previous.err, previous.started)[1]) {
      flags.push({ key: `provider_error_increase/${key}`, installation: value.installation, provider: value.provider, current_rate: error, previous_rate: oldError, starts: value.started });
    }
    if (oldYield - yieldRate >= 0.1 - 1e-12 && yieldRate <= oldYield * 0.8 && interval95(value.ok, value.started)[1] < interval95(previous.ok, previous.started)[0]) {
      flags.push({ key: `provider_yield_drop/${key}`, installation: value.installation, provider: value.provider, current_rate: yieldRate, previous_rate: oldYield, starts: value.started });
    }
  }
  return flags;
}

export function sustainedFlags(previous, flags) {
  const counts = Object.fromEntries(flags.map(flag => [flag, Math.min(2, Number(previous?.[flag] || 0) + 1)]));
  return { counts, confirmed: flags.filter(flag => counts[flag] >= 2) };
}

async function hostRows(sql, config) {
  const body = await hostQuery(`${sql} SETTINGS readonly=1,max_threads=1,max_execution_time=15,max_memory_usage=1073741824 FORMAT JSONEachRow`, config);
  return body.trim() ? body.trim().split('\n').map(line => JSON.parse(line)) : [];
}

async function unresolvedSample(config) {
  const response = await fetch(config.sourceUrl, { method: 'POST', headers: { 'X-ClickHouse-User': config.sourceUser, 'X-ClickHouse-Key': config.sourcePassword },
    signal: AbortSignal.timeout(20000), body: `SELECT id FROM (
      SELECT lower(hex(SHA256(concat('rktad',char(0),lower(pixel_id),char(0),pppid,char(0),'md5',char(0),md5)))) id
      FROM pixel_identity.rktad_sync_hit_events_all WHERE received_at>=now()-INTERVAL 24 HOUR AND received_at<now()-INTERVAL 20 MINUTE
      AND event_kind='identity' AND ${humanEventSQL()} AND pixel_id_ok=1 AND pppid!='' AND match(md5,'^[0-9a-f]{32}$')
      UNION ALL SELECT lower(hex(SHA256(concat('rktad',char(0),lower(pixel_id),char(0),pppid,char(0),'sha256',char(0),sha256)))) id
      FROM pixel_identity.rktad_sync_hit_events_all WHERE received_at>=now()-INTERVAL 24 HOUR AND received_at<now()-INTERVAL 20 MINUTE
      AND event_kind='identity' AND ${humanEventSQL()} AND pixel_id_ok=1 AND pppid!='' AND match(sha256,'^[0-9a-f]{64}$'))
      GROUP BY id ORDER BY cityHash64(id,intDiv(toUnixTimestamp(now()),300)) LIMIT 128
      SETTINGS max_threads=1,max_execution_time=15,max_memory_usage=1073741824 FORMAT JSONEachRow` });
  if (!response.ok) throw new Error('source observation check failed');
  const text = await response.text();
  const ids = text.trim() ? text.trim().split('\n').map(line => JSON.parse(line).id) : [];
  if (ids.some(id => !/^[0-9a-f]{64}$/.test(id))) throw new Error('invalid observation check response');
  let found = 0, errors = 0;
  for (let at = 0; at < ids.length; at += 64) {
    const keys = ids.slice(at, at + 64).map(id => `'${id}'`).join(',');
    const rows = await hostRows(`SELECT source_result_id,status FROM ${config.resultTable} FINAL WHERE source='rktad' AND source_result_id IN (${keys})`, config);
    found += new Set(rows.map(row => row.source_result_id)).size;
    errors += rows.filter(row => row.status === 'error').length;
  }
  return { sampled: ids.length, unresolved: ids.length - found, error_results: errors, minimum_age_minutes: 20, window_hours: 24 };
}

export async function main(env = process.env, { writeState = true } = {}) {
  const directory = env.IDENTITY_STATE_DIR || '/var/lib/rktad-identity';
  const errors = [], checked = { at: new Date().toISOString() };
  try { checked.checkpoint = await readCheckpoint(env.IDENTITY_CHECKPOINT_FILE || path.join(directory, 'progress.json')); }
  catch { errors.push('identity_checkpoint_unreadable'); }
  try { checked.worker = JSON.parse(await readFile(env.IDENTITY_HEALTH_FILE || path.join(directory, 'health.json'), 'utf8')); }
  catch { errors.push('identity_worker_health_unavailable'); }
  const config = readConfig(env);
  // readConfig honors explicit source settings; the monitor's CH_USER remains
  // restricted to payloads, while source observations use the existing catchup role.
  config.sourceUser = env.IDENTITY_SOURCE_CH_USER || 'identity_source';
  config.sourcePassword = env.IDENTITY_SOURCE_CH_PASSWORD || env.CH_CATCHUP_PASSWORD || '';
  try { checked.sample = await unresolvedSample(config); } catch { errors.push('identity_observation_check_failed'); }
  try {
    [checked.reads] = await hostRows(`SELECT failed,scan_limit_failures,latest_failure FROM pixel.identity_consumer_health_v1`, config);
  } catch { errors.push('identity_consumer_check_failed'); }
  try {
    [checked.publications] = await hostRows(`SELECT sumIf(n, age = 0) AS last_24h, medianExactIf(n, age > 0) AS baseline_median
      FROM (SELECT intDiv(dateDiff('second', emitted_at, now64(6)), 86400) AS age, toUInt64(count()) AS n
        FROM pixel.identity_changes_v1 WHERE source='rktad' AND emitted_at > now64(6) - INTERVAL 8 DAY AND emitted_at <= now64(6)
        GROUP BY age)`, config);
  } catch { errors.push('identity_publication_check_failed'); }
  let changes = [];
  try {
    const current = windowOptions({ minutes: 30 }), day = 86400000;
    const previous = windowOptions({ start: new Date(Date.parse(current.start) - day).toISOString(), end: new Date(Date.parse(current.end) - day).toISOString() });
    const currentRows = await query(legQuery(current, { byInstallation: true }));
    const previousRows = await query(legQuery(previous, { byInstallation: true }));
    changes = assessProviderChanges(currentRows, previousRows);
    checked.provider_comparison = { current, previous, changes };
  } catch { errors.push('identity_provider_comparison_failed'); }
  const flags = [...assessIdentityOperations({ ...checked, errors }), ...changes.map(change => change.key)];
  const file = path.join(directory, 'monitor.json');
  let previous = null;
  try { previous = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') flags.push('identity_monitor_state_unreadable'); }
  const freshPrevious = previous && Date.now() - Date.parse(previous.at) <= 10 * 60000;
  const assessment = sustainedFlags(freshPrevious ? previous.counts : {}, flags);
  const result = { ...checked, ...assessment, flags, note: 'Unresolved counts are a rotating 128-key sample, not a backlog total. Provider comparisons are descriptive, not causal.' };
  if (writeState) await atomicState(file, result);
  console.log(JSON.stringify({ event: 'identity_operational_health', at: result.at, completed_until: checked.checkpoint?.completed_until, worker_status: checked.worker?.status,
    sample: checked.sample, reads: checked.reads, publications: checked.publications, flags, confirmed: assessment.confirmed, provider_changes: changes }));
  for (const flag of assessment.confirmed) console.error(`ALERT: identity: ${flag}`);
  if (assessment.confirmed.length) process.exitCode = 1;
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.env, { writeState: !process.argv.includes('--no-state') }).catch(() => { console.error('ALERT: identity health check failed'); process.exitCode = 2; });
}
