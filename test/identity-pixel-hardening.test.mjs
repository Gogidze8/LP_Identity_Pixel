import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const TEMPLATE = readFileSync(new URL('../src/pixel/obf-template.js', import.meta.url), 'utf8');
const INSTALL = '5d81440d-520a-48e0-966f-ffa240bcb832';
const OTHER_INSTALL = '5d81440d-520a-48e0-966f-ffa240bcb833';
const HASH = 'Abcdef0123456789Abcdef0123456789';
const encoded = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture({ fetchImpl, liImpl, abortController = AbortController } = {}) {
  const posts = [], calls = [], timers = new Map(), scripts = [];
  const storage = new Map();
  let nextTimer = 0, nextUuid = 0;
  const originalConsole = { log() {}, info() {}, debug() {}, warn() {} };
  const document = {
    cookie: 'dsb=existing-browser-id',
    currentScript: null,
    createElement: () => ({}),
    head: { appendChild(script) {
      scripts.push(script);
      if (liImpl) return liImpl(context, script);
      context.liQ.resolve = (ok) => ok({ md5: HASH, sha2: HASH + HASH });
      script.onload();
    } },
  };
  const context = vm.createContext({
    document, URL, Blob, atob, AbortController: abortController,
    crypto: { randomUUID: () => `uuid-${++nextUuid}` },
    console: { ...originalConsole },
    location: { href: 'https://publisher.example/visit' },
    localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    navigator: { sendBeacon: (url, body) => { posts.push({ url, body }); return true; } },
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    fetch: (url, options) => {
      calls.push({ url, options });
      if (fetchImpl) return fetchImpl(url, options);
      return Promise.resolve({ ok: true, headers: { get: () => 'application/json' },
        json: () => Promise.resolve({ md5_lower_case: HASH, md5_email: HASH, tuid: 'provider-tuid' }) });
    },
  });
  context.window = context;
  function run({ install = INSTALL, custom = encoded({ pppid: 'page-1' }), host = 'cdn.rktad.com' } = {}) {
    document.currentScript = { src: `https://${host}/sync/resolve?i=${install}` };
    vm.runInContext(TEMPLATE.replace('__INSTALL__', JSON.stringify(install))
      .replace('__CUSTOM_U__', JSON.stringify(custom)), context);
  }
  async function bodies() {
    return Promise.all(posts.map(async ({ body }) => JSON.parse(await body.text())));
  }
  async function fireTimers(delay) {
    for (const [id, timer] of [...timers]) if (timer.delay === delay) {
      timers.delete(id);
      timer.callback();
    }
    await flush();
  }
  return { run, bodies, calls, posts, context, timers, scripts, originalConsole, fireTimers };
}

const terminal = (posts, leg) => posts.filter((p) => p.tag === 'h' && p.data.leg === leg && p.data.st !== 'start');
const identities = (posts) => posts.filter((p) => ['li', 'fxf', 'td'].includes(p.tag));

test('normal identity run preserves every provider hash, correlation and request settings', async () => {
  const f = fixture();
  const custom = encoded({ pppid: 'page-ü-1', customer: 'café' });
  f.run({ custom, host: 'fortnum.leadpipe.com' });
  await flush();
  const posts = await f.bodies();
  assert.equal(posts.length, 10);
  assert.deepEqual(identities(posts).map(({ tag, data }) => ({ tag, data })), [
    { tag: 'li', data: { md5: HASH, sha256: HASH + HASH } },
    { tag: 'fxf', data: { md5: HASH, tuid: 'provider-tuid' } },
    { tag: 'td', data: { md5: HASH } },
  ]);
  for (const post of posts) {
    assert.equal(post.i, INSTALL);
    assert.equal(post.u, custom);
    assert.equal(post.b, 'existing-browser-id');
    assert.equal(post.pxv, '1.0.7');
  }
  assert.ok(f.posts.every(({ url }) => url === 'https://fortnum.leadpipe.com/id'));
  assert.match(f.scripts[0].src, /^https:\/\/b-code\.liadm\.com\/lc2\.js$/);
  assert.deepEqual(f.calls.map(({ url }) => new URL(url).hostname), ['a.usbrowserspeed.com', 'alocdn.com']);
  assert.ok(f.calls.every(({ options }) => options.credentials === 'include'));
  assert.equal(f.calls[0].options.headers.Accept, 'application/json');
  assert.equal(f.calls[1].options.headers, undefined);
  for (const key of Object.keys(f.originalConsole)) assert.equal(f.context.console[key], f.originalConsole[key]);
  for (const leg of ['li', 'fxf', 'td']) assert.equal(terminal(posts, leg).length, 1);
  assert.equal(f.timers.size, 0);
});

test('identical installation and page ID execute once across aliases and JSON spellings', async () => {
  const f = fixture();
  f.run({ custom: encoded({ pppid: 'page-ü-1', customer: 'café' }) });
  f.run({ install: INSTALL.toUpperCase(), custom: encoded({ customer: 'café', pppid: 'page-ü-1' }), host: 'fortnum.leadpipe.com' });
  await flush();
  assert.equal(f.scripts.length, 1);
  assert.equal(f.calls.length, 2);
  const posts = await f.bodies();
  assert.equal(posts.length, 10);
  assert.equal(new Set(posts.map((p) => p.run)).size, 1);
  assert.equal(identities(posts).length, 3);
});

test('different page IDs, installations and documents retain independent executions', async () => {
  const f = fixture();
  f.run();
  f.run({ custom: encoded({ pppid: 'page-2' }) });
  f.run({ install: OTHER_INSTALL });
  const otherDocument = fixture();
  otherDocument.run();
  await flush();
  assert.equal(identities(await f.bodies()).length, 9);
  assert.equal(new Set((await f.bodies()).map((p) => p.run)).size, 3);
  assert.equal(identities(await otherDocument.bodies()).length, 3);
});

test('legacy and invalid correlation values fail open instead of suppressing identification', async () => {
  for (const custom of ['', 'legacy:opaque', encoded({ pppid: '' }), encoded({ pppid: 'page-1', wrong: 1 }), encoded(['page-1'])]) {
    const f = fixture();
    f.run({ custom }); f.run({ custom });
    await flush();
    assert.equal(identities(await f.bodies()).length, 6, custom);
  }
  const legacy = fixture();
  legacy.run({ install: '', custom: '' }); legacy.run({ install: '', custom: '' });
  await flush();
  assert.equal(identities(await legacy.bodies()).length, 6);
});

test('null and false responses emit a single empty terminal outcome', async () => {
  for (const json of [null, false]) {
    const f = fixture({ fetchImpl: () => Promise.resolve({ ok: true, headers: { get: () => 'application/json' }, json: () => Promise.resolve(json) }) });
    f.run(); await flush();
    for (const leg of ['fxf', 'td']) {
      const events = terminal(await f.bodies(), leg);
      assert.equal(events.length, 1); assert.equal(events[0].data.st, 'empty');
    }
    assert.equal(f.timers.size, 0);
  }
});

test('the six-second deadline includes body parsing and rejects late identification', async () => {
  for (const abortController of [AbortController, undefined]) {
    const resolutions = [];
    const f = fixture({ abortController: abortController ?? null, fetchImpl: () => Promise.resolve({ ok: true,
      headers: { get: () => 'application/json' }, json: () => new Promise((resolve) => resolutions.push(resolve)) }) });
    f.run(); await flush();
    assert.equal(resolutions.length, 2, 'headers received and both bodies pending');
    assert.equal(f.timers.size, 2, 'body reads retain their timers');
    await f.fireTimers(6000);
    for (const resolve of resolutions) resolve({ md5_lower_case: HASH, md5_email: HASH });
    await flush();
    const posts = await f.bodies();
    assert.equal(identities(posts).length, 1, 'only the completed LI result was sent');
    for (const leg of ['fxf', 'td']) {
      const events = terminal(posts, leg);
      assert.equal(events.length, 1); assert.equal(events[0].data.st, 'err'); assert.equal(events[0].data.detail, 'timeout');
    }
    if (abortController) assert.ok(f.calls.every(({ options }) => options.signal.aborted));
  }
});

test('malformed JSON, HTTP errors and thrown fetch setup finish once', async () => {
  const implementations = [
    () => Promise.resolve({ ok: true, headers: { get: () => 'application/json' }, json: () => Promise.reject(new SyntaxError('invalid JSON')) }),
    () => Promise.resolve({ ok: false, status: 403, url: 'https://provider.example/blocked' }),
    () => { throw new Error('fetch setup failed'); },
  ];
  for (const fetchImpl of implementations) {
    const f = fixture({ fetchImpl }); f.run(); await flush(); await f.fireTimers(6000);
    for (const leg of ['fxf', 'td']) {
      const events = terminal(await f.bodies(), leg);
      assert.equal(events.length, 1); assert.equal(events[0].data.st, 'err');
    }
    assert.equal(f.timers.size, 0);
  }
});

test('LiveIntent setup and resolver exceptions do not prevent the other providers', async () => {
  for (const setup of ['queue', 'resolve']) {
    const f = fixture({ liImpl: (_context, script) => script.onload() });
    if (setup === 'queue') f.context.liQ = {};
    f.run(); await flush(); await f.fireTimers(8000);
    const posts = await f.bodies();
    const events = terminal(posts, 'li');
    assert.equal(events.length, 1); assert.equal(events[0].data.st, 'err');
    assert.deepEqual(identities(posts).map((p) => p.tag), ['fxf', 'td']);
  }
});

test('LiveIntent late load and repeated callbacks cannot send after a terminal outcome', async () => {
  const f = fixture({ liImpl() {} });
  f.run(); await flush(); await f.fireTimers(8000);
  let resolved = false;
  f.context.liQ.resolve = () => { resolved = true; };
  f.scripts[0].onload(); f.scripts[0].onerror();
  await flush();
  assert.equal(resolved, false);
  assert.equal(terminal(await f.bodies(), 'li').length, 1);

  const repeat = fixture({ liImpl: (context, script) => {
    context.liQ.resolve = (ok, fail) => { ok({ md5: HASH }); ok({ md5: 'other' }); fail(); };
    script.onload();
  } });
  repeat.run(); await flush();
  assert.equal(identities(await repeat.bodies()).filter((p) => p.tag === 'li').length, 1);
  assert.equal(terminal(await repeat.bodies(), 'li').length, 1);
});

test('receipt cohort retries a lost reply using identical provider bytes, then stops at matching receipt', async () => {
  const f = fixture();
  f.context.crypto.randomUUID = () => '8d81440d-520a-48e0-966f-ffa240bcb832';
  const listeners = new Set(), attempts = new Map(), providerFetch = f.context.fetch;
  f.context.document.addEventListener = (_,fn) => listeners.add(fn);
  f.context.document.removeEventListener = (_,fn) => listeners.delete(fn);
  f.context.fetch = async (url, opts) => {
    if (!url.endsWith('/id')) return providerFetch(url,opts);
    const e=JSON.parse(opts.body);
    if (!attempts.has(e.tag)) { attempts.set(e.tag,[opts.body]); throw Error('lost receipt'); }
    attempts.get(e.tag).push(opts.body);
    return {ok:true,text:async()=>e.delivery_id};
  };
  f.run(); await flush();
  assert.equal(attempts.size,3);
  for(const [first,second] of attempts.values()) assert.equal(first,second);
  assert.equal(listeners.size,0);
  assert.equal(f.timers.size,0);
});

test('hiding the page flushes a pending identity once even if the request times out later', async () => {
  const handlers = new Set(), f = fixture();
  f.context.crypto.randomUUID = () => '8d81440d-520a-48e0-966f-ffa240bcb832';
  f.context.document.addEventListener = (_,fn) => handlers.add(fn);
  f.context.document.removeEventListener = (_,fn) => handlers.delete(fn);
  const original = f.context.fetch;
  f.context.fetch = (url, opts) => url.endsWith('/id') ? new Promise(()=>{}) : original(url, opts);
  f.run(); await flush();
  assert.equal(handlers.size,3);
  f.context.document.visibilityState='hidden';
  for (const fn of [...handlers]) fn();
  await f.fireTimers(4000);
  assert.equal(handlers.size,0);
  const events=identities(await f.bodies());
  assert.equal(events.length,3);
  assert.equal(new Set(events.map(e=>e.delivery_id)).size,3);
});
