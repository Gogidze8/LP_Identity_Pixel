// Executes the actual obfuscated pixel templates against a minimal DOM mock
// and verifies browser-id cookie creation, persistence, and fallback — no
// manual injection of `b`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FULL = readFileSync(path.join(ROOT, 'src', 'pixel', 'obf-template.js'), 'utf8');

function makeDom(storage = new Map()) {
  const dom = {
    cookie: '',
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    head: { appendChild() {} },
    currentScript: undefined,
    createElement: () => ({ src: '', onload: null, onerror: null }),
  };
  return { dom, storage };
}

function runTemplate(tpl, {
  cookie = '',
  storage,
  formLeg = '',
  installId = '5d81440d-520a-48e0-966f-ffa240bcb832',
  customU = 'customer:value 42',
} = {}) {
  const { dom, storage: st } = makeDom(storage);
  dom.cookie = cookie;
  const beacons = [];
  const overrides = {
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: () => new Promise(() => {}),
    location: { href: 'https://site.example/page?utm_source=x' },
    navigator: { sendBeacon: (url, blob) => { beacons.push(blob); return true; } },
    localStorage: dom.localStorage,
    document: dom,
    AbortController: undefined,
  };
  const originals = {};
  for (const key of Object.keys(overrides)) {
    originals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value: overrides[key], writable: true, configurable: true });
  }
  const windowOriginal = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: globalThis, writable: true, configurable: true });
  const consoleSaved = { log: console.log, info: console.info, debug: console.debug, warn: console.warn };
  try {
    const source = tpl
      .replace('__INSTALL__', JSON.stringify(installId))
      .replace('__CUSTOM_U__', JSON.stringify(customU))
      .replace('__COLLECTOR_ORIGIN__', JSON.stringify('https://assets.rktad.com'))
      .replace('__FORM_LEG__', formLeg);
    (0, eval)(source);
    return { dom, storage: st, beacons };
  } finally {
    for (const key of Object.keys(overrides)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
    if (windowOriginal) Object.defineProperty(globalThis, 'window', windowOriginal);
    else delete globalThis.window;
    Object.assign(console, consoleSaved);
  }
}

async function beaconBodies(blobs) {
  const bodies = [];
  for (const blob of blobs) bodies.push(JSON.parse(await blob.text()));
  return bodies;
}

test('full pixel creates a persistent browser cookie and sends b with every post', async () => {
  const first = runTemplate(FULL);
  const cookie = /dsb=([^;]+)/.exec(first.dom.cookie);
  assert.ok(cookie, `cookie set: ${first.dom.cookie}`);
  assert.ok(first.dom.cookie.includes('secure'), 'cookie has Secure');
  assert.ok(first.dom.cookie.includes('max-age=31536000'), 'cookie is persistent');
  assert.equal(first.storage.get('dsb'), cookie[1], 'mirrored to localStorage');
  const bodies = await beaconBodies(first.beacons);
  assert.ok(bodies.length >= 4, `expected px+3 leg telemetry, got ${bodies.length}`);
  for (const body of bodies) {
    assert.equal(body.i, '5d81440d-520a-48e0-966f-ffa240bcb832');
    assert.equal(body.u, 'customer:value 42', 'every post carries opaque custom u');
    assert.equal(body.b, cookie[1], 'every post carries the cookie browser id');
    assert.ok(body.run, 'every post carries run_id');
  }
});

test('second execution reuses the stored browser id (persistence)', async () => {
  const first = runTemplate(FULL);
  const cookie = /dsb=([^;]+)/.exec(first.dom.cookie)[1];
  const again = runTemplate(FULL, { cookie: `dsb=${cookie}; other=1` });
  const bodies = await beaconBodies(again.beacons);
  for (const body of bodies) assert.equal(body.b, cookie);
  assert.equal(/dsb=([^;]+)/.exec(again.dom.cookie)[1], cookie, 'same id, no rotation');
});

test('localStorage fallback recovers the id when cookies are cleared', async () => {
  const first = runTemplate(FULL);
  const cookie = /dsb=([^;]+)/.exec(first.dom.cookie)[1];
  const again = runTemplate(FULL, { storage: first.storage, cookie: '' });
  const bodies = await beaconBodies(again.beacons);
  for (const body of bodies) assert.equal(body.b, cookie, 'recovered from localStorage');
  assert.equal(/dsb=([^;]+)/.exec(again.dom.cookie)[1], cookie, 'cookie re-created');
});

