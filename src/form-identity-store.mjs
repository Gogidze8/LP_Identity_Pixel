import { humanEventSQL } from './bot-policy.mjs';
import { hostQuery, loadRegistry, lookupFlat, lookupPrimary, sourceRows } from './identity-enrich.mjs';
import { isPage, pageKey, validateObservation } from './form-identity.mjs';

const settings = 'SETTINGS max_threads=2, max_execution_time=15, max_result_rows=50000, result_overflow_mode=\'throw\'';
const hexId = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const textRows = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const quoted = values => values.map(value => "'" + value + "'").join(',');
const sqlTime = ms => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');

function position(cursor) {
  if (!/^[0-9]{1,19}$/.test(cursor?.micros) || !hexId.test(cursor.id)) throw new Error('Invalid provider cursor');
  return "(fromUnixTimestamp64Micro(" + cursor.micros + ",'UTC'),'" + cursor.id + "')";
}

function pages(rows) {
  if (!rows.length || rows.length > 10000 || !rows.every(isPage)) throw new Error('Invalid form page keys');
  return rows.map(row => "(toUUID('" + row.source_pixel_id + "'),'" + row.pppid + "')").join(',');
}

export async function visitEvents(keys, source) {
  pages(keys);
  const events = await source(
    "SELECT lower(pixel_id) AS source_pixel_id, pppid, request_id, event_kind, page_host, tag, md5, sha256,"
    + " toUnixTimestamp64Milli(received_at) AS received_ms, (pixel_id_ok AND u_decode_ok) AS valid,"
    + " " + humanEventSQL() + " AS human,"
    + " lower(hex(SHA256(concat(lower(pixel_id),char(0),pppid,char(0),user_agent)))) AS agent_key,"
    // The pixel emits a v4 ID or a base36 fallback on older browsers.
    + " (match(rktad_cookie_id,'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')"
    + " OR (match(rktad_cookie_id,'^[0-9a-z]{20,24}$') AND length(arrayDistinct(extractAll(rktad_cookie_id,'.')))>=8)) AS stable_browser,"
    + " if(empty(rktad_cookie_id),'',lower(hex(SHA256(rktad_cookie_id)))) AS browser_key"
    + " FROM pixel_identity.rktad_sync_hit_events FINAL PREWHERE correlation_key IN (" + quoted(keys.map(pageKey)) + ") "
    + settings);
  if (!events.length) return [];
  // An entry in the sync MV alone does not prove that the geo gate actually
  // served the active loader. Verify it by the raw table's exact sorting key.
  const proofs = new Map();
  for (let offset = 0; offset < events.length; offset += 1000) {
    const requestKeys = events.slice(offset, offset + 1000).map(event => {
      event.received_ms = Number(event.received_ms);
      if (!Number.isSafeInteger(event.received_ms) || !uuid.test(event.request_id)) throw new Error('Invalid visit event');
      return "(toDateTime64('" + sqlTime(event.received_ms) + "',3,'UTC'),'" + event.request_id + "')";
    });
    const verified = await source(
      "WITH if(method='POST',JSONExtractString(tryBase64Decode(body_data),'run'),'') AS script_run"
      + " SELECT request_id, toUnixTimestamp64Milli(timestamp) AS received_ms, method,"
      + " if(empty(script_run),'',lower(hex(SHA256(script_run)))) AS run_key"
      + " FROM pixel_identity.raw_requests FINAL PREWHERE (timestamp,request_id) IN (" + requestKeys.join(',') + ")"
      + " WHERE lower(host) IN ('cdn.rktad.com','fortnum.leadpipe.com') AND response_status=200"
      + " AND response_mode='pixel' AND body_truncated=0 AND ((method='GET' AND splitByChar('?',url)[1]='/sync/resolve')"
      + " OR (method='POST' AND splitByChar('?',url)[1] IN ('/id','/id/'))) " + settings);
    for (const row of verified) proofs.set(row.request_id + ':' + row.received_ms, row);
  }
  for (const event of events) {
    const proof = proofs.get(event.request_id + ':' + event.received_ms);
    event.active = Boolean(proof && proof.method === (event.event_kind === 'loader' ? 'GET' : 'POST'));
    event.run_key = event.active ? proof.run_key : '';
  }
  return events;
}

export async function providerResults(keys, select) {
  const ids = await select("SELECT DISTINCT source_result_id FROM pixel.identity_results_by_page_v1"
    + " WHERE source='rktad' AND (source_pixel_id,pppid) IN (" + pages(keys) + ") " + settings);
  if (!ids.length) return [];
  if (ids.some(row => !hexId.test(row.source_result_id))) throw new Error('Invalid page lookup');
  const results = [];
  for (let i = 0; i < ids.length; i += 1000) {
    const subset = ids.slice(i, i + 1000);
    const current = await select("SELECT source,source_pixel_id,pppid,source_result_id,status,canonical_sha256,profile_pid_all,emitted_at"
      + " FROM pixel.identity_results_v1 FINAL PREWHERE source='rktad' AND source_result_id IN ("
      + quoted(subset.map(row => row.source_result_id)) + ") " + settings);
    const requested = new Set(keys.map(pageKey));
    if (current.length !== subset.length || current.some(row => !requested.has(pageKey(row)))) {
      throw new Error('Incomplete or inconsistent provider lookup');
    }
    results.push(...current);
  }
  return results;
}

export function formStore(config) {
  if (!config.hostHttpUrl) throw new Error('Form resolver requires authenticated HTTP transport');
  const query = (sql, input = '') => hostQuery(sql, config, input);
  const select = async sql => textRows(await query(sql + ' FORMAT JSONEachRow'));
  const source = async sql => {
    const rows = [];
    for await (const row of sourceRows(sql + ' FORMAT JSONEachRow', config)) rows.push(row);
    return rows;
  };
  return {
    query, select, source,
    async recordEvaluations(rows) {
      await query('INSERT INTO pixel.identity_form_evaluations_v1 (source_result_id,first_form_at,submitted,provider_people,outcome)'
        + ' SETTINGS async_insert=0 FORMAT JSONEachRow', lines(rows));
    },
    async ingest(rows) {
      rows.forEach(validateObservation);
      await query('INSERT INTO pixel.identity_form_observations_v1 SETTINGS async_insert=0 FORMAT JSONEachRow', lines(rows));
    },
    async observations(keys) {
      // A provider release can touch 10,000 pages at once. Bound the number
      // of tuple expressions independently of the feed's page size.
      const observed = [];
      for (let i = 0; i < keys.length; i += 1000) {
        const rows = await select('SELECT * FROM pixel.identity_form_observations_v1 FINAL WHERE (source_pixel_id,pppid) IN ('
          + pages(keys.slice(i, i + 1000)) + ') ' + settings);
        for (const row of rows) observed.push(validateObservation({ ...row, observed_ms: Number(row.observed_ms) }));
      }
      return observed;
    },
    async prior(keys) {
      return select('SELECT source_pixel_id,pppid,action,decision_digest FROM pixel.identity_form_results_v1 FINAL'
        + ' WHERE (source_pixel_id,pppid) IN (' + pages(keys) + ') ' + settings);
    },
    events: keys => visitEvents(keys, source),
    providers: keys => providerResults(keys, select),
    async providerFrontier() {
      const [row] = await select("SELECT toString(toUnixTimestamp64Micro(committed_emitted_at)) AS micros,"
        + " committed_source_result_id AS id FROM pixel.identity_change_commits_v1 FINAL WHERE source='rktad'");
      position(row);
      return row;
    },
    async providerChanges(cursor, upper) {
      const after = position(cursor), cap = position(upper);
      // Scalar time bounds prune parts on ClickHouse 26.1. The full cursor
      // pair remains authoritative at both boundaries, including ties.
      return select("SELECT source_pixel_id,pppid,toString(toUnixTimestamp64Micro(emitted_at)) AS micros,source_result_id AS id"
        + " FROM pixel.identity_changes_v1 FINAL WHERE source='rktad'"
        + " AND emitted_at >= fromUnixTimestamp64Micro(" + cursor.micros + ",'UTC')"
        + " AND emitted_at <= fromUnixTimestamp64Micro(" + upper.micros + ",'UTC')"
        + " AND (emitted_at,source_result_id) > " + after
        + " AND (emitted_at,source_result_id) <= " + cap
        + " ORDER BY source,emitted_at,source_result_id LIMIT 10000 " + settings);
    },
    async pageSlice(after, limit) {
      const condition = after ? ' WHERE (source_pixel_id,pppid) > ' + pages([after]) : '';
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('Invalid form refresh size');
      return select('SELECT DISTINCT source_pixel_id,pppid FROM pixel.identity_form_observations_v1'
        + condition + ' ORDER BY source_pixel_id,pppid LIMIT ' + limit + ' ' + settings);
    },
    async profiles(hashes) {
      if (!hashes.length) return {};
      if (hashes.some(value => !hexId.test(value))) throw new Error('Invalid form profile key');
      const registry = await loadRegistry(config);
      const primarySource = registry.find(row => row.source_role === 'primary');
      const flatSource = registry.find(row => row.source_role === 'supplement');
      const duplicates = new Set();
      const [primary, flat] = await Promise.all([
        lookupPrimary(hashes, primarySource, config, undefined, duplicates),
        lookupFlat(hashes, flatSource, config, duplicates),
      ]);
      return { primary, flat, duplicates };
    },
  };
}
