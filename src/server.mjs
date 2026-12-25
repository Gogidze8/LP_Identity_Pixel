import { createHash, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, readdir, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ChSink } from './ch-sink.mjs';
import { CaptureJournal } from './capture-journal.mjs';
import { botSignature, isAiAgent, isIdentityPath, BOT_POLICY_VERSION } from './bot-policy.mjs';
import { AutomationFilter, blockedNetwork, headerShape, ReloadLimiter } from './bot-networks.mjs';

const SOURCE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(SOURCE_DIR, '..');

// A valid, transparent 1x1 GIF89a image.
const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
  'base64',
);

const INSTALL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CUSTOM_U_MAX_BYTES = 512;
const INVALID_PIXEL_JS = '/* ds-px-invalid-params */\n(function(){})();';
const GATED_PIXEL_JS = '/* ds-px-geo-disabled-v1 */\n';

const IDENTITY_HOSTS = new Set(['cdn.rktad.com', 'fortnum.leadpipe.com']);
const OBF_TPL = readFileSync(path.join(SOURCE_DIR, 'pixel', 'obf-template.js'), 'utf8');
function pixelJs(installId, customU) {
  const values = { __INSTALL__: JSON.stringify(installId), __CUSTOM_U__: JSON.stringify(customU), __FORM_LEG__: '' };
  return OBF_TPL.replace(/__INSTALL__|__CUSTOM_U__|__FORM_LEG__/g, key => values[key]);
}

function pixelParams(requestUrl) {
  const params = new URL(requestUrl, 'http://local').searchParams;
  const hasInstall = params.has('i');
  const hasCustomU = params.has('u');
  const rawInstall = params.get('i') || '';
  const customU = params.get('u') || '';

  // No parameters is the legacy embed and remains supported. Once either
  // parameter is present, i must be a canonical UUID and u may occur only
  // alongside it. Reject oversized u values instead of silently truncating.
  if (!hasInstall && !hasCustomU) return { installId: '', customU: '', valid: true };
  if (!INSTALL_UUID.test(rawInstall)) return { installId: '', customU: '', valid: false };
  if (hasCustomU && Buffer.byteLength(customU, 'utf8') > CUSTOM_U_MAX_BYTES) {
    return { installId: '', customU: '', valid: false };
  }
  return {
    installId: rawInstall.toLowerCase(),
    customU: hasCustomU ? customU : '',
    valid: true,
  };
}

// Country allowlist for the provider legs (PIXEL_GEO_ALLOW=US,CA,...).
// Countries not listed get inert JavaScript. Empty list = gate disabled.
// Missing CF country + active gate = inert JavaScript (strict).
function geoAllows(country, allowlist) {
  if (!allowlist || allowlist.length === 0) return true;
  if (!country) return false;
  return allowlist.includes(String(country).toUpperCase());
}

function integerSetting(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function readConfig() {
  const responseMode = process.env.LISTENER_RESPONSE_MODE || 'gif';
  if (!['gif', 'no_content', 'pixel'].includes(responseMode)) {
    throw new Error('LISTENER_RESPONSE_MODE must be gif, no_content, or pixel');
  }

  return {
    host: process.env.LISTENER_HOST || '127.0.0.1',
    port: integerSetting('LISTENER_PORT', 8876, { max: 65535 }),
    logDir: path.resolve(
      process.env.LISTENER_LOG_DIR || path.join(PROJECT_DIR, 'logs'),
    ),
    journalDir: process.env.LISTENER_JOURNAL_DIR,
    statusFile: process.env.LISTENER_JOURNAL_STATUS,
    maxBodyBytes: integerSetting('LISTENER_MAX_BODY_BYTES', 5 * 1024 * 1024, {
      min: 1,
    }),
    logMaxBytes: integerSetting('LISTENER_LOG_MAX_BYTES', 256 * 1024 * 1024, {
      min: 1024,
    }),
    retentionFiles: integerSetting('LISTENER_LOG_RETENTION_FILES', 0),
    logQueueMaxBytes: integerSetting('LISTENER_LOG_QUEUE_MAX_BYTES', 32 * 1024 * 1024, { min: 1024 }),
    logQueueMaxRecords: integerSetting('LISTENER_LOG_QUEUE_MAX_RECORDS', 2048, { min: 1 }),
    responseMode,
    pixelGeoAllow: (process.env.PIXEL_GEO_ALLOW || '')
      .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    ch: {
      write: process.env.CH_WRITE === '1',
      url: process.env.CH_HTTP_URL || 'http://127.0.0.1:8124',
      user: process.env.CH_USER || 'default',
      password: process.env.CH_PASSWORD || '',
    },
  };
}

function compactTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:.]/g, '').replace('Z', 'Z');
}

export class JsonlWriter {
  constructor({ logDir, maxBytes, retentionFiles = 0,
    queueMaxBytes = 32 * 1024 * 1024, queueMaxRecords = 2048,
    append = appendFile, journalDir, statusFile }) {
    if (journalDir && retentionFiles) throw new Error('Journal requires external backup retention');
    this.journal = journalDir && new CaptureJournal({ dir: journalDir, logDir, statusFile, write: append });
    this.logDir = journalDir || logDir;
    this.maxBytes = maxBytes;
    this.retentionFiles = retentionFiles;
    this.currentPath = null;
    this.currentBytes = 0;
    this.sequence = journalDir ? randomInt(1e12) : 0;
    this.queue = Promise.resolve();
    this.queueMaxBytes = queueMaxBytes;
    this.queueMaxRecords = queueMaxRecords;
    this.pendingBytes = 0;
    this.pendingRecords = 0;
    this.append = this.journal ? this.journal.append.bind(this.journal) : append;
  }

  async initialize() {
    if (this.journal) await this.journal.initialize();
    await mkdir(this.logDir, { recursive: true, mode: 0o700 });
    await chmod(this.logDir, 0o700);
    await this.rotate();
  }

  async rotate() {
    this.sequence += 1;
    const filename = `requests-${compactTimestamp()}-${process.pid}-${this.sequence}.jsonl`;
    const nextPath = path.join(this.logDir, filename);
    await this.append(nextPath, '', { encoding: 'utf8', mode: 0o600 });
    await chmod(nextPath, 0o600);
    const nextBytes = (await stat(nextPath)).size;
    this.currentPath = nextPath;
    this.currentBytes = nextBytes;
    await this.applyRetention();
  }

  async applyRetention() {
    if (this.retentionFiles <= 0) return;
    const entries = (await readdir(this.logDir))
      .filter((name) => /^requests-\d{8}T\d{6}\d*Z-\d+-\d+\.jsonl$/.test(name))
      .sort();
    const removable = entries.slice(0, Math.max(0, entries.length - this.retentionFiles));
    for (const filename of removable) {
      if (path.join(this.logDir, filename) !== this.currentPath) {
        await rm(path.join(this.logDir, filename));
      }
    }
  }

  write(record) {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (this.pendingRecords >= this.queueMaxRecords || this.pendingBytes + bytes > this.queueMaxBytes) {
      const error = new Error('capture log queue is full; request was not acknowledged');
      error.code = 'LISTENER_BUSY';
      return Promise.reject(error);
    }
    this.pendingBytes += bytes;
    this.pendingRecords += 1;
    const write = this.queue.then(async () => {
      if (this.currentBytes > 0 && this.currentBytes + bytes > this.maxBytes) {
        await this.rotate();
      }
      try {
        await this.append(this.currentPath, line, { encoding: 'utf8', mode: 0o600 });
      } catch (error) {
        // An unsuccessful append can leave a partial last line. Use a new file
        // for the next record rather than concatenating it with that fragment.
        this.currentBytes = this.maxBytes;
        throw error;
      }
      this.currentBytes += bytes;
    }).finally(() => {
      this.pendingBytes -= bytes;
      this.pendingRecords -= 1;
    });
    // The caller receives this record's failure. Later requests still attempt
    // a fresh append, so a transient disk error cannot poison the entire chain.
    this.queue = write.catch(() => {});
    return write;
  }

  async close() {
    await this.queue;
    await this.journal?.close();
  }
}

function orderedHeaders(rawHeaders) {
  const pairs = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    pairs.push({ name: rawHeaders[index], value: rawHeaders[index + 1] ?? '' });
  }
  return pairs;
}

async function captureBody(request, maxBodyBytes) {
  const chunks = [];
  const hash = createHash('sha256');
  let receivedBytes = 0;
  let capturedBytes = 0;

  for await (const chunkValue of request) {
    const chunk = Buffer.isBuffer(chunkValue) ? chunkValue : Buffer.from(chunkValue);
    receivedBytes += chunk.length;
    hash.update(chunk);

    const remaining = maxBodyBytes - capturedBytes;
    if (remaining > 0) {
      const captured = chunk.subarray(0, remaining);
      chunks.push(captured);
      capturedBytes += captured.length;
    }
  }

  const captured = Buffer.concat(chunks, capturedBytes);
  return {
    encoding: 'base64',
    data: captured.toString('base64'),
    received_bytes: receivedBytes,
    captured_bytes: capturedBytes,
    truncated: receivedBytes > capturedBytes,
    sha256: hash.digest('hex'),
  };
}

function refererHost(referer) {
  try { return referer ? new URL(referer).hostname.toLowerCase() : ''; } catch { return ''; }
}

function headerValue(request, name) {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(', ') : value ?? null;
}

// v7: opaque install id. The browser carries ?i=<whatever>; we only record it.
function installMetaFromBody(body) {
  if (!body?.data) return null;
  try {
    const payload = JSON.parse(Buffer.from(body.data, 'base64').toString('utf8'));
    const installId = typeof payload?.i === 'string' ? payload.i : '';
    const customU = typeof payload?.u === 'string' ? payload.u : '';
    return installId ? { install_id: installId, custom_u: customU } : null;
  } catch {
    return null;
  }
}

function cloudflareMetadata(request) {
  const connectingIp = headerValue(request, 'cf-connecting-ip');
  const ray = headerValue(request, 'cf-ray');
  return {
    detected: Boolean(connectingIp || ray),
    connecting_ip: connectingIp,
    country: headerValue(request, 'cf-ipcountry'),
    ray,
    visitor: headerValue(request, 'cf-visitor'),
    worker: headerValue(request, 'cf-worker'),
  };
}

function requestPathname(url) {
  return (url || '').split('?', 1)[0] || '/';
}

function requestHostname(request) {
  return String(headerValue(request, 'host') || '').split(':', 1)[0].toLowerCase();
}

function responseDetailsFor(request, config, requestId) {
  if (request.method === 'OPTIONS') {
    return { status: 204, bytes: 0, mode: config.responseMode };
  }

  if (
    config.responseMode === 'pixel' &&
    request.method === 'GET' &&
    requestPathname(request.url) === '/sync/resolve'
  ) {
    const params = pixelParams(request.url);
    if (!params.valid) {
      return {
        status: 200,
        bytes: Buffer.byteLength(INVALID_PIXEL_JS),
        mode: 'pixel_invalid_params',
        body: INVALID_PIXEL_JS,
        contentType: 'application/javascript; charset=utf-8',
      };
    }
    const country = headerValue(request, 'cf-ipcountry') || '';
    const gated = !geoAllows(country, config.pixelGeoAllow);
    const js = gated ? GATED_PIXEL_JS : pixelJs(params.installId, params.customU);
    return { status: 200, bytes: Buffer.byteLength(js), mode: gated ? 'pixel_geo_disabled' : 'pixel', body: js, contentType: 'application/javascript; charset=utf-8' };
  }

  if (config.responseMode === 'no_content') {
    return { status: 204, bytes: 0, mode: config.responseMode };
  }

  return { status: 200, bytes: TRANSPARENT_GIF.length, mode: config.responseMode, body: TRANSPARENT_GIF, contentType: 'image/gif' };
}

function sendResponse(response, details, requestId) {
  response.setHeader('X-Listener-Request-ID', requestId);
  response.setHeader('Cache-Control', 'no-store, max-age=0');
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  response.setHeader('Access-Control-Max-Age', '86400');
  if (details.body !== undefined) {
    response.setHeader('Content-Type', details.contentType);
    response.setHeader('Content-Length', details.bytes);
  }
  response.writeHead(details.status);
  response.end(details.body ?? '');
}

export async function createListener(config = readConfig()) {
  const chConfig = {
     write: false,
     url: 'http://127.0.0.1:8124',
     user: 'default',
     password: '',
     ...(config.ch || {}),
  };
  const writer = new JsonlWriter({
    logDir: config.logDir,
    journalDir: config.journalDir,
    statusFile: config.statusFile,
    maxBytes: config.logMaxBytes,
    retentionFiles: config.retentionFiles,
    queueMaxBytes: config.logQueueMaxBytes,
    queueMaxRecords: config.logQueueMaxRecords,
  });
  await writer.initialize();
  const receipts = new Map();
  const reloadLimiter = new ReloadLimiter(config.reloadLimit || {});
  const automation = new AutomationFilter();

  const chSink = chConfig.write
    ? new ChSink({
        url: chConfig.url,
        user: chConfig.user,
        password: chConfig.password,
        onError: (message) => process.stderr.write(`${message}\n`),
      })
    : null;

  const server = http.createServer(async (request, response) => {
    const startedAt = new Date();
    const startedNs = process.hrtime.bigint();
    const requestId = randomUUID();

    try {
      if (!IDENTITY_HOSTS.has(requestHostname(request)) || requestPathname(request.url) === '/a.js') {
        request.resume(); response.writeHead(404, { 'Cache-Control': 'no-store' }); response.end(); return;
      }
      const pathname = requestPathname(request.url);
      // Declared AI agents are admitted; the resolver still excludes them from people.
      const agent = isIdentityPath(pathname) && isAiAgent(headerValue(request, 'user-agent'));
      let signature = isIdentityPath(pathname) && !agent
        ? botSignature(headerValue(request, 'user-agent'), headerValue(request, 'sec-ch-ua')) : null;
      if (!signature && isIdentityPath(pathname)) {
        // Cloudflare sets CF-Connecting-IP; the edge is reachable only through the tunnel.
        const clientIp = headerValue(request, 'cf-connecting-ip');
        const network = blockedNetwork(clientIp);
        if (network) signature = `Network:${network}`;
        const loader = request.method === 'GET' && pathname === '/sync/resolve';
        const post = request.method === 'POST' && (pathname === '/id' || pathname === '/id/');
        if (!signature && (loader || post)) {
          const site = refererHost(headerValue(request, 'referer') || (post && headerValue(request, 'origin')));
          const shape = !agent && (automation.match(request.headers, site, clientIp, loader)
            || (loader && headerShape({ userAgent: headerValue(request, 'user-agent'), accept: headerValue(request, 'accept'),
            secFetchSite: headerValue(request, 'sec-fetch-site'), secChUa: headerValue(request, 'sec-ch-ua'),
            referer: headerValue(request, 'referer') })));
          if (shape) signature = `Headers:${shape}`;
          else if (loader && reloadLimiter.hit(clientIp, site)) signature = 'ReloadLimit';
        }
      }
      if (signature) {
        request.resume();
        // Audit the decision, never the query string, cookies, IP or POST body.
        // Replay excludes identity/capture rows; its request-ID acknowledgement remains.
        await writer.write({ schema_version: 1, event: 'bot_blocked', request_id: requestId,
          timestamp: startedAt.toISOString(), bot_policy: BOT_POLICY_VERSION, bot_signature: signature,
          request: { host: requestHostname(request), method: request.method, url: requestPathname(request.url) },
          response: { status: 403, mode: 'bot_blocked', bytes: 0 } });
        response.writeHead(403, { 'Cache-Control': 'no-store', 'Content-Length': '0' });
        response.end(); return;
      }
      const body = await captureBody(request, config.maxBodyBytes);
      const durationMs = Number(process.hrtime.bigint() - startedNs) / 1e6;

      const record = {
        schema_version: 1,
        request_id: requestId,
        timestamp: startedAt.toISOString(),
        duration_ms: Number(durationMs.toFixed(3)),
        install: installMetaFromBody(body),
        transport: {
          http_version: request.httpVersion,
          encrypted_at_listener: Boolean(request.socket.encrypted),
          peer_address: request.socket.remoteAddress ?? null,
          peer_port: request.socket.remotePort ?? null,
          origin_peer_ip: headerValue(request, 'x-origin-peer-ip'),
          origin_scheme: headerValue(request, 'x-origin-scheme'),
        },
        request: {
          method: request.method ?? null,
          url: request.url ?? null,
          host: request.headers.host ?? null,
          raw_headers: orderedHeaders(request.rawHeaders),
          headers: request.headers,
          raw_trailers: orderedHeaders(request.rawTrailers),
          trailers: request.trailers,
          body,
        },
        attribution: {
          referer: headerValue(request, 'referer'),
          origin: headerValue(request, 'origin'),
          user_agent: headerValue(request, 'user-agent'),
          x_forwarded_for: headerValue(request, 'x-forwarded-for'),
          true_client_ip: headerValue(request, 'true-client-ip'),
          cloudflare: cloudflareMetadata(request),
        },
        response: null,
      };
      const responseDetails = responseDetailsFor(request, config, requestId);
      record.response = { status: responseDetails.status, bytes: responseDetails.bytes, mode: responseDetails.mode };
      // Append before acknowledging the browser. This is not an fsync/power-loss
      // guarantee; failed writes must never receive a successful acknowledgement.
      if (request.method === 'POST' && request.url === '/id' && !body.truncated && body.received_bytes <= 65536) {
        let event;
        try { event = JSON.parse(Buffer.from(body.data, 'base64').toString('utf8')); } catch {}
        if (event && ['li','fxf','td'].includes(event.tag) && INSTALL_UUID.test(event.run)
            && event.delivery_id === event.run + '.' + event.tag) {
          // Scope idempotency to the exact serialized event, including its installation.
          const digest = body.sha256;
          const stableId = [digest.slice(0,8),digest.slice(8,12),digest.slice(12,16),
            digest.slice(16,20),digest.slice(20,32)].join('-');
          record.request_id = stableId;
          const prior = receipts.get(digest);
          const receipt = Buffer.from(event.delivery_id);
          const details = { status: prior ? 200 : 201, mode: 'identity_receipt', bytes: receipt.length,
            body: receipt, contentType: 'text/plain; charset=utf-8' };
          if (prior) await prior;
          else {
            record.response = { status: 201, mode: details.mode, bytes: receipt.length };
            const writing = writer.write(record);
            receipts.set(digest, writing);
            try { await writing; } catch (error) { receipts.delete(digest); throw error; }
            if (receipts.size > 16384) receipts.delete(receipts.keys().next().value);
            if (chSink) chSink.push(record);
          }
          sendResponse(response, details, stableId);
          return;
        }
      }
      await writer.write(record);
      sendResponse(response, responseDetails, requestId);
      if (chSink) chSink.push(record);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`listener request error ${requestId}: ${message}\n`);
      if (!response.headersSent) {
        response.writeHead(error.code === 'LISTENER_BUSY' ? 503 : 500, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        response.end('listener error\n');
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  });

  server.on('clientError', async (error, socket) => {
    const record = {
      schema_version: 1,
      request_id: randomUUID(),
      timestamp: new Date().toISOString(),
      event: 'client_error',
      peer_address: socket.remoteAddress ?? null,
      peer_port: socket.remotePort ?? null,
      error: { name: error.name, message: error.message, code: error.code ?? null },
    };
    try {
      await writer.write(record);
      if (chSink) chSink.push(record);
    } catch (writeError) {
      process.stderr.write(`listener client-error capture failed: ${writeError.message}\n`);
    } finally {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  return {
    server,
    writer,
    async close() {
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
      try { await writer.close(); }
      finally { if (chSink) await chSink.close(); }
    },
  };
}

async function main() {
  const config = readConfig();
  const listener = await createListener(config);
  await new Promise((resolve, reject) => {
    listener.server.once('error', reject);
    listener.server.listen(config.port, config.host, resolve);
  });

  const address = listener.server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  process.stdout.write(
    `datasdk raw listener ready on http://${config.host}:${port}; logs=${config.logDir}; clickhouse=${config.ch.write ? 'on' : 'off'}\n`,
  );

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`received ${signal}; closing listener\n`);
    try {
      await listener.close();
      process.exitCode = 0;
    } catch (error) {
      process.stderr.write(`listener shutdown failed: ${error.stack || error}\n`);
      process.exitCode = 1;
    }
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
  });
}
