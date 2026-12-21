import { browserScope, isPage, pageKey } from './form-identity.mjs';

const settings = " SETTINGS max_threads=2,max_execution_time=20,max_result_rows=50000,result_overflow_mode='throw'";
const quote = value => {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid scoped key');
  return "'" + value + "'";
};
const ms = value => {
  if (!Number.isSafeInteger(value) || value < 1e12 || value >= 1e13) throw new Error('Invalid visit time');
  return "fromUnixTimestamp64Milli(" + value + ",'UTC')";
};
const idSQL = "lower(hex(SHA256(concat('ip_form',char(0),toString(source_pixel_id),char(0),pppid))))";
const rowLines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

// Browser keys never enter the consumer feed. Only page keys that first
// passed the existing form resolver can become rules.
export function returnStore(db) {
  const select = sql => db.select(sql + settings);
  const write = (table, rows) => db.query('INSERT INTO pixel.identity_form_' + table
    + '_v1 SETTINGS async_insert=0 FORMAT JSONEachRow', rowLines(rows));
  return {
    query: db.query, observations: db.observations, events: db.events,
    async progress() {
      const rows = await select('SELECT * FROM pixel.identity_form_return_progress_v1 FINAL');
      if (!rows.length) {
        const [check] = await select('SELECT (SELECT count() FROM pixel.identity_form_browser_rules_v1)'
          + '+(SELECT count() FROM pixel.identity_form_return_changes_v1)'
          + '+(SELECT count() FROM pixel.identity_form_return_results_v1) AS existing');
        if (Number(check.existing)) throw new Error('Missing return progress on nonempty dataset');
        return null;
      }
      if (rows.length !== 1) throw new Error('Conflicting return progress');
      const p = rows[0];
      return { id: p.id, start_ms: Number(p.start_ms), covered_ms: Number(p.covered_ms),
        revisit_ms: Number(p.revisit_ms), version: String(p.version) };
    },
    saveProgress: cursor => write('return_progress', [cursor]),
    saveRules: rows => write('browser_rules', rows),
    async pendingRules() {
      const rows = await select('SELECT e.source_result_id AS source_result_id,e.checked_at AS checked_at,e.outcome AS outcome,'
        + ' o.source_pixel_id AS source_pixel_id,o.pppid AS pppid,'
        + ' r.scope_key AS previous_scope,r.request_id AS previous_request,'
        + ' r.loader_ms AS previous_loader,r.form_ms AS previous_time,'
        + ' r.seed AS previous_seed,r.ordinary AS previous_ordinary'
        + ' FROM (SELECT * FROM pixel.identity_form_evaluations_v1 FINAL) e'
        + ' LEFT JOIN (SELECT * FROM pixel.identity_form_browser_rules_v1 FINAL) r ON r.source_result_id=e.source_result_id'
        + ' LEFT JOIN (SELECT DISTINCT source_pixel_id,pppid,' + idSQL + ' AS form_id'
        + ' FROM pixel.identity_form_observations_v1 FINAL) o ON o.form_id=e.source_result_id'
        + ' WHERE r.checked_at<e.checked_at OR empty(r.source_result_id)'
        + ' ORDER BY e.first_form_at,e.source_result_id LIMIT 1001');
      if (rows.some(row => !isPage(row))) throw new Error('Missing form evidence');
      return rows;
    },
    async candidates(from, end) {
      // Filter the projected columns by the server time range before reading
      // any raw browser value. The raw ID never leaves source ClickHouse.
      const pages = await db.source('SELECT DISTINCT lower(pixel_id) AS source_pixel_id,pppid,page_host,'
        + " lower(hex(SHA256(rktad_cookie_id))) AS browser_key FROM pixel_identity.rktad_sync_hit_events"
        + ' PREWHERE received_at >= ' + ms(from) + ' AND received_at < ' + ms(end)
        + " WHERE event_kind='identity' AND pixel_id_ok AND u_decode_ok AND notEmpty(page_host)"
        + " AND (length(rktad_cookie_id)=36 OR length(rktad_cookie_id) BETWEEN 20 AND 24) LIMIT 30001" + settings);
      if (pages.length > 30000) return null;
      const candidates = new Map();
      for (const page of pages) {
        if (!isPage(page)) continue;
        const scope = browserScope(page.source_pixel_id, page.page_host, page.browser_key);
        if (!scope) continue;
        if (!candidates.has(scope)) candidates.set(scope, new Map());
        candidates.get(scope).set(pageKey(page), { source_pixel_id: page.source_pixel_id, pppid: page.pppid });
      }
      return candidates;
    },
    async rules(scopes, end) {
      const result = [];
      ms(end);
      for (let i=0; i<scopes.length; i+=2500) {
        const hits = await select('SELECT r.source_result_id AS source_result_id,r.source_pixel_id AS source_pixel_id,'
          + ' r.pppid AS pppid,r.scope_key AS scope_key,r.form_ms AS form_ms,r.loader_ms AS loader_ms,'
          + ' r.submitted AS submitted,r.seed AS seed,r.ordinary AS ordinary,o.email AS email,'
          + ' o.observed_ms AS observed_ms,o.submitted AS evidence_submitted'
          + ' FROM (SELECT * FROM pixel.identity_form_browser_rules_v1 FINAL WHERE scope_key IN ('
          + scopes.slice(i,i+2500).map(quote).join(',') + ') AND loader_ms < ' + end + ') r'
          + ' LEFT JOIN (SELECT * FROM pixel.identity_form_observations_v1 FINAL) o'
          + ' ON o.source_pixel_id=r.source_pixel_id AND o.pppid=r.pppid AND o.request_id=r.request_id');
        for (const row of hits) {
          if (!isPage(row) || !row.email || row.observed_ms !== row.form_ms || row.submitted !== row.evidence_submitted) {
            throw new Error('Missing or inconsistent form evidence');
          }
          result.push({ ...row, form_ms: Number(row.form_ms), loader_ms: Number(row.loader_ms) });
        }
      }
      return result;
    },
    prior: (from, end) => select('SELECT source_pixel_id,pppid,observed_at,loader_observed_at,action,decision_digest'
      + ' FROM pixel.identity_form_return_results_v1 FINAL WHERE observed_at >= ' + ms(from)
      + ' AND observed_at < ' + ms(end) + ' LIMIT 3001'),
  };
}
