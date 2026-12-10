import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import http from 'node:http';
import { createListener } from '../src/server.mjs';
import { organizedRow, payloadRow } from '../src/transform.mjs';

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        text: () => Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function fixture(t) {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'rktad-forms-'));
  const listener = await createListener({ logDir, logMaxBytes: 1048576, maxBodyBytes: 1048576,
    retentionFiles: 0, responseMode: 'pixel', pixelGeoAllow: ['US'] });
  await new Promise(resolve => listener.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await listener.close(); await rm(logDir, { recursive: true }); });
  const origin = `http://127.0.0.1:${listener.server.address().port}`;
  return {
    origin,
    async script(host, route, country = 'DE') {
      const response = await request(origin + route, { headers: { Host: host, 'CF-IPCountry': country } });
      assert.match(response.headers['content-type'], /javascript/);
      return response.text();
    },
    async records() {
      await listener.writer.close();
      const files = await readdir(logDir);
      return (await Promise.all(files.map(f => readFile(path.join(logDir, f), 'utf8'))))
        .flatMap(text => text.trim().split('\n').filter(Boolean).map(JSON.parse));
    },
  };
}

function browser({ crypto = webcrypto, beacon = true, send = async () => {} } = {}) {
  const listeners = new Map();
  const posts = [];
  const requests = [];
  const scripts = [];
  const pending = [];
  const document = {
    cookie: '', currentScript: { src: 'https://assets.rktad.com/a.js' },
    addEventListener(type, handler) {
      listeners.set(type, [...(listeners.get(type) || []), handler]);
    },
    createElement: () => ({}), head: { appendChild: el => scripts.push(el) },
  };
  function post(url, body) {
    pending.push((async () => {
      const text = typeof body === 'string' ? body : await body.text();
      posts.push({ url, body: JSON.parse(text) });
      await send(url, text);
    })());
  }
  const context = vm.createContext({ document, crypto, URL, JSON, Blob, TextEncoder, Uint8Array,
    atob, Date, Math, console: { log() {}, info() {}, debug() {}, warn() {} },
    location: { href: 'https://shop.example/signup' },
    localStorage: { getItem() { throw Error('storage forbidden'); }, setItem() { throw Error('storage forbidden'); } },
    navigator: { sendBeacon(url, body) { if (!beacon) return false; post(url, body); return true; } },
    fetch(url, options = {}) {
      requests.push(String(url));
      if (['https://assets.rktad.com/id', 'https://company.leadpipe.com/id', 'https://internal.datasdk.ai/id'].includes(String(url))) post(url, options.body);
      return Promise.resolve({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) });
    },
    setTimeout: () => 1, clearTimeout() {},
  });
  context.window = context;
  return { context, document, posts, requests, scripts, listeners,
    run(code) { vm.runInContext(code, context); },
    fire(type, target) { for (const fn of listeners.get(type) || []) fn({ target }); },
    async drain() {
      // WebCrypto runs asynchronously outside the VM microtask queue.
      for (let i = 0; i < 100 && !pending.length; i++) await new Promise(r => setTimeout(r, 5));
      await Promise.all(pending);
    },
  };
}

for (const host of ['cdn.rktad.com', 'fortnum.leadpipe.com']) {
  test(`${host} identity alias preserves parameters, posts to itself, and keeps geo gating`, async t => {
    const f = await fixture(t);
    const b = browser();
    const install = '12345678-1234-4234-8234-123456789abc';
    const custom = 'same-opaque-customer-value';
    const route = `/sync/resolve?i=${install}&u=${custom}`;
    b.document.currentScript.src = `https://${host}${route}`;
    b.run(await f.script(host, route, 'US'));
    await b.drain();
    assert.ok(b.posts.length > 0);
    assert.ok(b.posts.every(p => p.url === `https://${host}/id`
      && p.body.i === install && p.body.u === custom && p.body.run && p.body.b));
    assert.equal(b.listeners.size, 0);
    assert.match(await f.script(host, route, 'DE'), /ds-px-geo-disabled/);
    assert.match(await f.script(host, '/sync/resolve?i=bad', 'US'), /ds-px-invalid-params/);
  });
}
