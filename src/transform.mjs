import { createHash } from 'node:crypto';

const HEX32 = /^[0-9a-f]{32}$/i;
const HEX40 = /^[0-9a-f]{40}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;
export const TESTY = /^(deadbeef|0+|f+|1234|test|abc)$/i;

const textValue = (value) => typeof value === 'string' ? value : '';
const pageTimestamp = (value) => {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
};

function chTs(iso) {
  return String(iso || '').replace('T', ' ').replace('Z', '');
}

function isoToMs(iso) { return Date.parse(iso); }

function parseQuery(query) {
  const out = {
    utm_source: '', utm_medium: '', utm_campaign: '', utm_term: '', utm_content: '',
    gclid: '', gad_source: '', srsltid: '', fbclid: '', others: {},
  };
  if (!query) return out;
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    const value = eq === -1 ? '' : pair.slice(eq + 1);
    const decoded = safeDecode(value);
    switch (key) {
      case 'utm_source': out.utm_source = decoded; break;
      case 'utm_medium': out.utm_medium = decoded; break;
      case 'utm_campaign': out.utm_campaign = decoded; break;
      case 'utm_term': out.utm_term = decoded; break;
      case 'utm_content': out.utm_content = decoded; break;
      case 'gclid': out.gclid = decoded; break;
      case 'gad_source': out.gad_source = decoded; break;
      case 'srsltid': out.srsltid = decoded; break;
      case 'fbclid': out.fbclid = decoded; break;
      default: out.others[key] = decoded;
    }
  }
  return out;
}

function safeDecode(value) {
  try { return decodeURIComponent(value.replace(/\+/g, ' ')); } catch { return value; }
}

function parseUrl(url) {
  url = textValue(url);
  try {
    const u = new URL(url);
    return { host: u.host, path: u.pathname || '/', query: u.search ? u.search.slice(1) : '' };
  } catch {
    const q = (url || '').indexOf('?');
    const pathname = q === -1 ? (url || '') : (url || '').slice(0, q);
    const query = q === -1 ? '' : (url || '').slice(q + 1);
    const m = /^https?:\/\/([^/]+)/.exec(url || '');
    return { host: m ? m[1] : '', path: pathname || '/', query };
  }
}

function sessionId(ip, ua, tsMs) {
  const bucket = Math.floor(tsMs / (30 * 60 * 1000)) * (30 * 60 * 1000);
  return createHash('md5').update(`${ip || ''}|${ua || ''}|${bucket}`).digest('hex');
}

function rawRow(record) {
  if (record.event === 'bot_blocked') return null;
  const req = record.request || {};
  const attr = record.attribution || {};
  const cf = attr.cloudflare || {};
  const body = req.body || {};
  const resp = record.response || {};
  const err = record.error || {};
  return {
    request_id: record.request_id,
    timestamp: chTs(record.timestamp),
    event: record.event || 'request',
    duration_ms: record.duration_ms,
    http_version: (record.transport || {}).http_version || '',
    encrypted_at_listener: (record.transport || {}).encrypted_at_listener ? 1 : 0,
    peer_address: (record.transport || {}).peer_address || record.peer_address || '',
    peer_port: (record.transport || {}).peer_port ?? record.peer_port ?? null,
    origin_peer_ip: (record.transport || {}).origin_peer_ip || '',
    origin_scheme: (record.transport || {}).origin_scheme || '',
    method: req.method || '',
    url: req.url || '',
    host: req.host || '',
    raw_headers: JSON.stringify(req.raw_headers || []),
    headers: JSON.stringify(req.headers || {}),
    raw_trailers: JSON.stringify(req.raw_trailers || []),
    trailers: JSON.stringify(req.trailers || {}),
    body_encoding: body.encoding || '',
    body_data: body.data || '',
    body_received_bytes: body.received_bytes ?? 0,
    body_captured_bytes: body.captured_bytes ?? 0,
    body_truncated: body.truncated ? 1 : 0,
    body_sha256: body.sha256 || '',
    referer: attr.referer || '',
    origin: attr.origin || '',
    user_agent: attr.user_agent || '',
    x_forwarded_for: attr.x_forwarded_for || '',
    true_client_ip: attr.true_client_ip || '',
    cf_detected: cf.detected ? 1 : 0,
    cf_connecting_ip: cf.connecting_ip || '',
    cf_country: cf.country || '',
    cf_ray: cf.ray || '',
    cf_visitor: cf.visitor || '',
    cf_worker: cf.worker || '',
    response_status: resp.status ?? 0,
    response_bytes: resp.bytes ?? 0,
    response_mode: resp.mode || '',
    error_name: err.name || '',
    error_message: err.message || '',
    error_code: err.code || '',
  };
}

function hashPayload(body) {
  if (!body?.data) return null;
  try {
    return JSON.parse(Buffer.from(body.data, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function organizedRow(record) {
  if (record.event === 'bot_blocked') return null;
  const req = record.request || {};
  const attr = record.attribution || {};
  const cf = attr.cloudflare || {};
  const tsMs = isoToMs(record.timestamp);
  const ip = cf.connecting_ip || (record.transport || {}).peer_address || '';
  const ua = attr.user_agent || '';
  const method = req.method || '';
  const pathname = textValue(req.url).split('?', 1)[0];
  const isSync = method === 'GET' && pathname === '/sync/resolve';
  const isId = method === 'POST' && pathname.replace(/\/+$/, '').endsWith('/id');

  const syncQuery = isSync ? ((req.url || '').split('?')[1] || '') : '';
  const syncParams = isSync ? parseQuery(syncQuery) : null;
  const payload = isId ? hashPayload(req.body || {}) : null;

  const pageUrl = textValue(payload?.url) || (isSync ? textValue(attr.referer) : (textValue(attr.referer) || textValue(req.url)));
  const parsed = parseUrl(pageUrl);
  const utm = parseQuery(parsed.query);

  const row = {
    request_id: record.request_id,
    event: isId ? 'id_post' : isSync ? 'pixel_load' : 'other',
    session_id: sessionId(ip, ua, tsMs),
    timestamp: chTs(record.timestamp),
    host: parsed.host,
    page_url: pageUrl,
    page_path: parsed.path,
    page_query: parsed.query,
    install_id: payload && typeof payload.i === 'string'
      ? payload.i
      : (syncParams ? syncParams.others.i || '' : ''),
    custom_u: payload && typeof payload.u === 'string'
      ? payload.u
      : (syncParams ? syncParams.others.u || '' : ''),
    utm_source: utm.utm_source, utm_medium: utm.utm_medium, utm_campaign: utm.utm_campaign,
    utm_term: utm.utm_term, utm_content: utm.utm_content,
    gclid: utm.gclid, gad_source: utm.gad_source, srsltid: utm.srsltid, fbclid: utm.fbclid,
    referer: attr.referer || '',
    user_agent: ua,
    cf_connecting_ip: ip,
    cf_country: cf.country || '',
    tag: '', hash_type: '', hash: '', tuid: '',
    page_ts: pageTimestamp(payload?.ts),
    client_id: syncParams ? syncParams.others.client_id || '' : '',
    client_uid: syncParams ? syncParams.others.client_uid || '' : '',
    body_sha256: (req.body || {}).sha256 || '',
    run_id: textValue(payload?.run),
    browser_id: textValue(payload?.b),
    email_plaintext: '',
  };

  if (payload) {
    row.tag = textValue(payload.tag);
    const data = payload.data || {};
    row.tuid = textValue(data.tuid);
    const candidates = [];
    if (payload.tag === 'input' && textValue(data.email)) {
      // Typed email: server-side computes md5+sha256 of the normalized value.
      const normalized = data.email.trim().toLowerCase();
      row.email_plaintext = normalized;
      candidates.push(
        ['md5', createHash('md5').update(normalized).digest('hex')],
        ['sha256', createHash('sha256').update(normalized).digest('hex')],
      );
    } else {
      for (const [kind, regex] of [['md5', HEX32], ['sha1', HEX40], ['sha256', HEX64]]) {
        // Validate strings without changing provider-supplied spelling/case.
        const v = textValue(data[kind]);
        if (regex.test(v) && !TESTY.test(v)) candidates.push([kind, v]);
      }
    }
    if (candidates.length === 0 && row.tuid) candidates.push(['tuid', row.tuid]);
    if (candidates.length === 0) return row;
    return candidates.map(([hashType, hashValue]) => {
      const copy = { ...row };
      copy.hash_type = hashType;
      copy.hash = hashValue;
      return copy;
    });
  }
  return row;
}

function payloadRow(record) {
  if (record.event === 'bot_blocked') return null;
  const req = record.request || {};
  const attr = record.attribution || {};
  const cf = attr.cloudflare || {};
  const pathname = textValue(req.url).split('?', 1)[0];
  if (req.method !== 'POST' || !pathname.replace(/\/+$/, '').endsWith('/id')) return null;
  const body = req.body || {};
  let payload = null;
  let payloadText = '';
  try {
    payloadText = body.data ? Buffer.from(body.data, 'base64').toString('utf8') : '';
    payload = payloadText ? JSON.parse(payloadText) : null;
  } catch {
    payload = null;
  }
  const data = (payload && payload.data) || {};
  return {
    request_id: record.request_id,
    received_at: chTs(record.timestamp),
    tag: textValue(payload?.tag) || 'unknown',
    // Preserve whitespace, key order and number spelling; raw retains exact bytes.
    payload: payloadText,
    install_id: payload && typeof payload.i === 'string' ? payload.i : '',
    custom_u: payload && typeof payload.u === 'string' ? payload.u : '',
    md5: textValue(data.md5),
    sha256: textValue(data.sha256),
    tuid: textValue(data.tuid),
    run_id: textValue(payload?.run),
    browser_id: textValue(payload?.b),
    email_plaintext: textValue(data.email),
    page_url: textValue(payload?.url),
    page_ts: pageTimestamp(payload?.ts),
    referer: attr.referer || '',
    cf_connecting_ip: cf.connecting_ip || '',
    cf_country: cf.country || '',
    user_agent: attr.user_agent || '',
  };
}

export { chTs, isoToMs, parseQuery, parseUrl, sessionId, rawRow, organizedRow, payloadRow };
