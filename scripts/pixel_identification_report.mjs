// Read-only, bounded pixel measurements. No provider calls or database writes.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IDENTITY_TAGS = "('h','li','fxf','td')";
const SETTINGS = 'SETTINGS max_execution_time=45, max_memory_usage=1073741824, max_threads=2, max_result_rows=20000, result_overflow_mode=\'throw\'';
const n = (value) => Number(value || 0);
const time = (value) => `parseDateTime64BestEffort('${new Date(value).toISOString()}')`;
const release = "if(JSONExtractString(payload,'pxv') = '', 'legacy', JSONExtractString(payload,'pxv'))";

export function windowOptions({ start, end, minutes = 60, graceSeconds = 120, excludeInstall = [], now = Date.now() } = {}) {
  if (!Number.isFinite(Number(minutes)) || minutes <= 0 || minutes > 1440) throw new Error('minutes must be >0 and <=1440');
  if (!Number.isInteger(Number(graceSeconds)) || graceSeconds < 0 || graceSeconds > 600) throw new Error('grace-seconds must be an integer from 0 to 600');
  if (!Array.isArray(excludeInstall) || excludeInstall.length>100 || excludeInstall.some((id)=>!/^[-0-9a-f]{36}$/i.test(id))) throw new Error('Excluded installations must be UUIDs (maximum 100)');
  const endMs = end ? Date.parse(end) : Math.floor((now - graceSeconds * 1000) / 60000) * 60000;
  const startMs = start ? Date.parse(start) : endMs - minutes * 60000;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs || endMs - startMs > 86400000) throw new Error('Use valid UTC times with a window of at most 24 hours');
  if (endMs + graceSeconds * 1000 > now) throw new Error('Window must end at least grace-seconds before now');
  return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(), grace_seconds: Number(graceSeconds), minutes: (endMs - startMs) / 60000, ...(excludeInstall.length ? {excluded_installations:[...new Set(excludeInstall)]} : {}) };
}

export async function query(sql) {
  const url = (process.env.CH_HTTP_URL || 'http://127.0.0.1:8124').replace(/\/+$/, '');
  const response = await fetch(`${url}/?default_format=JSONEachRow`, {
    method: 'POST', body: `${sql}\n${SETTINGS}\nFORMAT JSONEachRow`,
    headers: { 'X-ClickHouse-User': process.env.CH_USER || 'rktad_monitor', 'X-ClickHouse-Key': process.env.CH_PASSWORD || '' },
    signal: AbortSignal.timeout(50000),
  });
  if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${(await response.text()).slice(0,1500)}`);
  const body = await response.text();
  return body.trim() ? body.trim().split('\n').map((line) => JSON.parse(line)) : [];
}

export function interval95(identified, visitors) {
  if (!visitors) return null;
  const p = identified / visitors, z2 = 1.96 ** 2, denominator = 1 + z2 / visitors;
  const center = (p + z2 / (2 * visitors)) / denominator;
  const width = 1.96 * Math.sqrt(p * (1 - p) / visitors + z2 / (4 * visitors ** 2)) / denominator;
  return [Math.max(0, center - width), Math.min(1, center + width)];
}
function metric(identified, visitors) {
  return { visitors: n(visitors), identified: n(identified), rate: n(visitors) ? n(identified) / n(visitors) : null, interval_95: interval95(n(identified), n(visitors)) };
}
function bounds(window, grace = false) {
  const end = grace ? new Date(Date.parse(window.end) + window.grace_seconds * 1000).toISOString() : window.end;
  return `received_at >= ${time(window.start)} AND received_at < ${time(end)}` + (window.excluded_installations?.length ? ` AND install_id NOT IN (${window.excluded_installations.map((id)=>`'${id}'`).join(',')})` : '');
}

// Start-anchored run cohorts: outcomes may arrive during the grace period.
// Group by actual run IDs rather than counting replayed physical rows.
export function legQuery(window, { byInstallation = false } = {}) {
  const installation = byInstallation ? 'install_id, ' : '';
  return `SELECT release, ${installation}leg, count() AS started, sum(start_posts - 1) AS repeated_start_posts,
    countIf(outcome='ok') AS ok, countIf(outcome='empty') AS empty,
    countIf(outcome='err') AS err, countIf(outcome='') AS unknown
  FROM (
    SELECT ${release} AS release, install_id, run_id,
      JSONExtractString(payload,'data','leg') AS leg,
      minIf(received_at, JSONExtractString(payload,'data','st')='start') AS started_at,
      uniqExactIf(request_id, JSONExtractString(payload,'data','st')='start') AS start_posts,
      argMaxIf(JSONExtractString(payload,'data','st'), tuple(received_at,request_id),
        JSONExtractString(payload,'data','st') IN ('ok','empty','err')) AS outcome
    FROM pixel_identity.payloads PREWHERE ${bounds(window, true)}
    WHERE tag='h' AND run_id != '' AND JSONExtractString(payload,'data','leg') IN ('px','li','fxf','td')
    GROUP BY release, install_id, run_id, leg
  ) WHERE start_posts > 0 AND started_at < ${time(window.end)}
  GROUP BY release, ${installation}leg ORDER BY release, ${installation}leg`;
}

export async function collect(window, runQuery = query) {
  const [overall] = await runQuery(`SELECT count() AS physical_rows, uniqExact(request_id) AS requests,
    uniqExact(browser_id) AS visitors,
    uniqExactIf(browser_id, md5 != '' OR sha256 != '') AS identified,
    uniqExactIf(browser_id, browser_id != '' AND tag IN ${IDENTITY_TAGS}) AS identity_visitors,
    uniqExactIf(browser_id, browser_id != '' AND tag IN ${IDENTITY_TAGS} AND (md5 != '' OR sha256 != '')) AS identity_identified,
    uniqExactIf(request_id,browser_id='') AS requests_without_browser_id
    FROM pixel_identity.payloads PREWHERE ${bounds(window)}`);
  const cohorts = await runQuery(`SELECT
    multiIf(GROUPING(install_id)=0,'installation',GROUPING(cf_country)=0,'country',GROUPING(tag)=0,'provider','release') AS dimension,
    multiIf(GROUPING(install_id)=0,install_id,GROUPING(cf_country)=0,cf_country,GROUPING(tag)=0,tag,'all') AS value,
    ${release} AS release,
    uniqExact(browser_id) AS visitors,
    uniqExactIf(browser_id,md5 != '' OR sha256 != '') AS identified,
    uniqExact(request_id) AS requests, uniqExact(run_id) AS runs
    FROM pixel_identity.payloads PREWHERE ${bounds(window)}
    WHERE browser_id != '' AND tag IN ${IDENTITY_TAGS}
    GROUP BY GROUPING SETS ((release),(release,install_id),(release,cf_country),(release,tag))
    ORDER BY dimension, release, visitors DESC, value`);
  const legs = await runQuery(legQuery(window));
  const duplicates = await runQuery(`SELECT release, count() AS page_pairs,
    countIf(runs>1) AS pairs_with_multiple_runs, sum(greatest(runs-1,0)) AS extra_runs,
    countIf(browsers>1) AS pairs_with_multiple_browser_ids
    FROM (
      SELECT ${release} AS release, install_id,
        JSONExtractString(tryBase64URLDecode(custom_u),'pppid') AS pppid,
        uniqExact(run_id) AS runs, uniqExact(browser_id) AS browsers
      FROM pixel_identity.payloads PREWHERE ${bounds(window)}
      WHERE tag='h' AND run_id != '' AND browser_id != ''
        AND JSONExtractString(payload,'data','leg')='px' AND JSONExtractString(payload,'data','st')='start'
        AND pppid != ''
      GROUP BY release, install_id, pppid
    ) GROUP BY release ORDER BY release`);
  return {
    schema_version: 1, generated_at: new Date().toISOString(), window,
    definition: 'Agreed rate: distinct browser_id with md5 or sha256 / distinct browser_id across all payloads. Includes empty browser_id as one distinct value if present; see identity_nonempty for the identity-pixel-only cohort.',
    agreed: metric(overall?.identified, overall?.visitors),
    identity_nonempty: metric(overall?.identity_identified, overall?.identity_visitors),
    capture: { physical_rows: n(overall?.physical_rows), requests: n(overall?.requests), requests_without_browser_id: n(overall?.requests_without_browser_id) },
    cohorts: cohorts.map((row) => ({ ...row, ...metric(row.identified,row.visitors), requests:n(row.requests), runs:n(row.runs) })),
    legs: legs.map((row) => Object.fromEntries(Object.entries(row).map(([key,value]) => [key,['release','leg'].includes(key) ? value : n(value)]))),
    duplicate_page_pairs: duplicates.map((row) => Object.fromEntries(Object.entries(row).map(([key,value]) => [key,key==='release' ? value : n(value)]))),
    caveats: [
      'Hash collection is not the same as a matched person in pixel.identity_results_v1.',
      'These rates cover received payloads: a complete failure before the first received POST is invisible here.',
      'Before/after traffic and provider availability can change. Browser observations are not independent randomized trials; confidence intervals are descriptive.',
      'Provider cohorts contain only received provider result POSTs; use leg outcomes for provider yield.',
      'Legacy means no pxv field, not proof of a specific old release. A browser may appear in multiple releases/cohorts.',
      'Duplicate pairs count multiple runs for the same installation + pppid within each release inside the window; cross-release duplicate runs are not combined. Repeated page IDs across reloads can also appear here.',
    ],
  };
}

export function compareMetric(current, baseline, { minimumVisitors = 500, relativeDrop = 0.10 } = {}) {
  if (!current?.visitors || !baseline?.visitors) return { status:'insufficient_data', alert:false };
  const delta = current.rate - baseline.rate;
  const enough = current.visitors >= minimumVisitors && baseline.visitors >= minimumVisitors;
  // Conservative interval separation avoids treating a small fluctuation as a regression.
  const separated = current.interval_95[1] < baseline.interval_95[0];
  const relative = baseline.rate > 0 ? delta / baseline.rate : null;
  const materialDecline = relative !== null && relative <= -relativeDrop + Number.EPSILON * 4;
  const alert = enough && separated && materialDecline;
  return { status: alert ? 'possible_drop' : !enough ? 'insufficient_data' : materialDecline ? 'observed_drop_inconclusive' : 'no_large_drop_detected', alert,
    current_visitors:current.visitors, baseline_visitors:baseline.visitors,
    current_rate:current.rate, baseline_rate:baseline.rate, change_percentage_points:delta*100,
    relative_change:relative, minimum_visitors:minimumVisitors, relative_drop_threshold:relativeDrop,
    intervals_separated:separated };
}
export function compareReports(current, baseline, options) {
  const installations = current.cohorts.filter((c) => c.dimension==='installation').map((c) => {
    // Baseline installations may span releases; do not sum distinct visitor counts.
    const candidates = baseline.cohorts.filter((b) => b.dimension==='installation' && b.value===c.value);
    if (candidates.length !== 1) return null;
    return { installation:c.value, release:c.release, ...compareMetric(c,candidates[0],options) };
  }).filter(Boolean);
  const sameDuration=current.window.minutes===baseline.window.minutes;
  const baselineVisitors=baseline.identity_nonempty.visitors, currentVisitors=current.identity_nonempty.visitors;
  const possibleCaptureLoss=sameDuration && baselineVisitors>=500 && currentVisitors<baselineVisitors*0.2;
  return { baseline_window:baseline.window, current_window:current.window,
    received_visitor_volume:{baseline:baselineVisitors,current:currentVisitors,ratio:baselineVisitors ? currentVisitors/baselineVisitors : null,alert:possibleCaptureLoss,status:possibleCaptureLoss ? 'possible_traffic_or_capture_loss' : 'no_severe_volume_drop_detected'},
    equal_window_duration:current.window.minutes===baseline.window.minutes,
    matching_exclusions:JSON.stringify([...(current.window.excluded_installations||[])].sort())===JSON.stringify([...(baseline.window.excluded_installations||[])].sort()),
    agreed:compareMetric(current.agreed,baseline.agreed,options),
    identity_nonempty:compareMetric(current.identity_nonempty,baseline.identity_nonempty,options),
    releases:current.cohorts.filter((c)=>c.dimension==='release').map((c)=>({release:c.release,...compareMetric(c,baseline.identity_nonempty,options)})),
    installations,
    note:'Possible drops require investigation; this is a historical comparison, not a causal A/B test.' };
}
function args(argv) {
  const out = {};
  for (let i=0;i<argv.length;i++) {
    const key=argv[i]; if(key==='--help') {out.help=true;continue;} if(key==='--summary') {out.summary=true;continue;} if(key==='--exclude-install' && argv[i+1]) { (out.excludeInstall ||= []).push(argv[++i]); continue; }
    if(!['--start','--end','--minutes','--grace-seconds','--out','--compare'].includes(key)||!argv[i+1]) throw new Error(`Unknown or incomplete argument ${key}`);
    out[key.slice(2).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=argv[++i];
  }
  return out;
}
export async function main(argv=process.argv.slice(2)) {
  const options=args(argv);
  if(options.help) {console.log('Usage: node scripts/pixel_identification_report.mjs [--minutes 60] [--grace-seconds 120] [--start UTC --end UTC] [--compare baseline.json] [--out result.json] [--summary] [--exclude-install UUID]\nUses CH_HTTP_URL, CH_USER, CH_PASSWORD. SELECT only. Exit 1 means a possible identification drop; exit 2 means the report failed.');return;}
  const report=await collect(windowOptions(options));
  if(options.compare) report.comparison=compareReports(report,JSON.parse(await fs.readFile(options.compare,'utf8')));
  if(options.out) {await fs.mkdir(path.dirname(options.out),{recursive:true,mode:0o700});await fs.writeFile(options.out,`${JSON.stringify(report,null,2)}\n`,{mode:0o600,flag:'wx'});}
  const printable=options.summary ? { generated_at:report.generated_at, window:report.window, agreed:report.agreed, identity_nonempty:report.identity_nonempty, releases:report.cohorts.filter((c)=>c.dimension==='release'), duplicate_page_pairs:report.duplicate_page_pairs, comparison:report.comparison ? {...report.comparison,installations:report.comparison.installations.filter((c)=>c.alert)} : undefined } : report;
  console.log(JSON.stringify(printable));
  if(report.comparison && [report.comparison.received_visitor_volume,report.comparison.agreed,report.comparison.identity_nonempty,...report.comparison.releases,...report.comparison.installations].some((m)=>m.alert)) process.exitCode=1;
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) main().catch((error)=>{console.error(error.stack||String(error));process.exitCode=2;});
