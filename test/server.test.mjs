import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createListener } from '../src/server.mjs';

const INSTALL_ID = '5d81440d-520a-48e0-966f-ffa240bcb832';
const CUSTOM_U = 'customer:account 42';

async function request({ port, method = 'GET', route = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const outgoing = http.request(
      { host: '127.0.0.1', port, path: route, method, headers: { Host: 'cdn.rktad.com', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', ...headers } },
      (incoming) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => {
          resolve({
            status: incoming.statusCode,
            headers: incoming.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    outgoing.on('error', reject);
    if (body) outgoing.write(body);
    outgoing.end();
  });
}

test('captures binary-safe request data and Cloudflare attribution', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'datasdk-listener-'));
  const listener = await createListener({
    host: '127.0.0.1',
    port: 0,
    logDir,
    maxBodyBytes: 1024,
    logMaxBytes: 1024 * 1024,
    retentionFiles: 0,
    responseMode: 'gif',
  });

  try {
    await new Promise((resolve, reject) => {
      listener.server.once('error', reject);
      listener.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = listener.server.address();
    const payload = Buffer.from([0x00, 0xff, 0x41, 0x42]);
    const response = await request({
      port,
      method: 'POST',
      route: '/collect?customer=abc',
      headers: {
        Host: 'cdn.rktad.com',
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
        Referer: 'https://example.com/page',
        'User-Agent': 'listener-test/1.0',
        'CF-Connecting-IP': '203.0.113.9',
        'CF-IPCountry': 'US',
        'CF-Ray': 'test-ray-FRA',
      },
      body: payload,
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'image/gif');
    assert.ok(response.body.length > 0);

    await listener.writer.close();
    const files = await readdir(logDir);
    assert.equal(files.length, 1);
    const lines = (await readFile(path.join(logDir, files[0]), 'utf8')).trim().split('\n');
    const record = JSON.parse(lines[0]);
    assert.equal(record.request.method, 'POST');
    assert.equal(record.request.url, '/collect?customer=abc');
    assert.equal(record.request.body.data, payload.toString('base64'));
    assert.equal(record.request.body.truncated, false);
    assert.equal(record.attribution.referer, 'https://example.com/page');
    assert.equal(record.attribution.cloudflare.connecting_ip, '203.0.113.9');
    assert.equal(record.attribution.cloudflare.country, 'US');
    assert.equal(record.attribution.cloudflare.detected, true);
  } finally {
    await listener.close();
    await rm(logDir, { recursive: true, force: true });
  }
});

test('marks bodies larger than the capture limit as truncated', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'datasdk-listener-limit-'));
  const listener = await createListener({
    host: '127.0.0.1',
    port: 0,
    logDir,
    maxBodyBytes: 3,
    logMaxBytes: 1024 * 1024,
    retentionFiles: 0,
    responseMode: 'no_content',
  });

  try {
    await new Promise((resolve, reject) => {
      listener.server.once('error', reject);
      listener.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = listener.server.address();
    const response = await request({ port, method: 'POST', body: Buffer.from('abcdef') });
    assert.equal(response.status, 204);

    await listener.writer.close();
    const [filename] = await readdir(logDir);
    const record = JSON.parse((await readFile(path.join(logDir, filename), 'utf8')).trim());
    assert.equal(record.request.body.data, Buffer.from('abc').toString('base64'));
    assert.equal(record.request.body.received_bytes, 6);
    assert.equal(record.request.body.captured_bytes, 3);
    assert.equal(record.request.body.truncated, true);
  } finally {
    await listener.close();
    await rm(logDir, { recursive: true, force: true });
  }
});

test('pixel mode serves identity-leg JS on /sync/resolve only', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'datasdk-listener-pixel-'));
  const listener = await createListener({
    host: '127.0.0.1',
    port: 0,
    logDir,
    maxBodyBytes: 1024,
    logMaxBytes: 1024 * 1024,
    retentionFiles: 0,
    responseMode: 'pixel',
  });

  try {
    await new Promise((resolve, reject) => {
      listener.server.once('error', reject);
      listener.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = listener.server.address();

    const pixel = await request({
      port,
      method: 'GET',
      route: `/sync/resolve?i=${INSTALL_ID}&u=${encodeURIComponent(CUSTOM_U)}`,
    });
    assert.equal(pixel.status, 200);
    assert.match(pixel.headers['content-type'], /^application\/javascript/);
    const js = pixel.body.toString('utf8');
    assert.ok(js.includes('ds-px-v8-obf14'));
    assert.ok(!js.includes('datasdk-form-'));
    assert.ok(js.includes(INSTALL_ID));
    assert.ok(js.includes(JSON.stringify(CUSTOM_U)));
    assert.ok(js.includes('window.liQ'));
    assert.ok(!js.includes('crypto.subtle'));
    assert.ok(js.includes('atob'));
    assert.ok(!js.includes('a.usbrowserspeed.com'));
    assert.ok(!js.includes('alocdn.com'));
    assert.ok(!js.includes('b-code.liadm.com'));
    assert.ok(!js.includes('Content-Type'));
    assert.ok(!js.includes("'li'"));
    assert.ok(!js.includes("'fxf'"));
    assert.ok(!js.includes("'td'"));

    const uOnly = await request({
      port,
      method: 'GET',
      route: `/sync/resolve?u=${encodeURIComponent(CUSTOM_U)}`,
    });
    assert.equal(uOnly.status, 200);
    assert.ok(uOnly.body.toString('utf8').includes('ds-px-invalid-params'));
    assert.ok(!uOnly.body.toString('utf8').includes('window.liQ'));

    const malformedInstall = await request({
      port,
      method: 'GET',
      route: '/sync/resolve?i=not-a-uuid',
    });
    assert.ok(malformedInstall.body.toString('utf8').includes('ds-px-invalid-params'));

    const oversizedCustom = await request({
      port,
      method: 'GET',
      route: `/sync/resolve?i=${INSTALL_ID}&u=${'x'.repeat(513)}`,
    });
    assert.ok(oversizedCustom.body.toString('utf8').includes('ds-px-invalid-params'));

    const legacy = await request({ port, method: 'GET', route: '/sync/resolve' });
    assert.ok(legacy.body.toString('utf8').includes('ds-px-v8-obf14'));

    const ipPixel = await request({
      port,
      method: 'GET',
      route: `/a.js?i=${INSTALL_ID}&u=customer-value`,
      headers: { Host: 'assets.rktad.com' },
    });
    assert.equal(ipPixel.status, 404);

    const ipPixelOnProductionHost = await request({
      port,
      method: 'GET',
      route: `/a.js?i=${INSTALL_ID}`,
      headers: { Host: 'cdn.rktad.com' },
    });
    assert.equal(ipPixelOnProductionHost.status, 404);

    const other = await request({ port, method: 'GET', route: '/robots.txt' });
    assert.equal(other.status, 200);
    assert.equal(other.headers['content-type'], 'image/gif');

    const preflight = await request({
      port,
      method: 'OPTIONS',
      route: '/id',
      headers: {
        Origin: 'https://partner.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], '*');
    assert.match(preflight.headers['access-control-allow-headers'], /content-type/i);
    assert.match(preflight.headers['access-control-allow-methods'], /POST/);

    const receiver = await request({
      port,
      method: 'POST',
      route: '/id',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        tag: 'fxf',
        data: { md5: 'abc' },
        i: INSTALL_ID,
        u: CUSTOM_U,
        url: 'https://x.com/',
        ts: 1,
      })),
    });
    assert.equal(receiver.status, 200);

    await listener.writer.close();
    const [filename] = await readdir(logDir);
    const lines = (await readFile(path.join(logDir, filename), 'utf8')).trim().split('\n');
    const records = lines.map((line) => JSON.parse(line));
    assert.equal(records.length, 8);
    const ipPixelRecord = records.find((record) => record.request.url?.startsWith('/a.js?'));
    assert.equal(ipPixelRecord, undefined);
    const idRecord = records.find(
      (record) => record.request.url === '/id' && record.request.method === 'POST',
    );
    assert.ok(idRecord);
    assert.deepEqual(idRecord.install, { install_id: INSTALL_ID, custom_u: CUSTOM_U });
    assert.equal(idRecord.request.body.sha256.length, 64);
    assert.ok(JSON.parse(Buffer.from(idRecord.request.body.data, 'base64').toString('utf8')).data.md5 === 'abc');
    const preflightRecord = records.find((record) => record.request.method === 'OPTIONS');
    assert.equal(preflightRecord.response.status, 204);
  } finally {
    await listener.close();
    await rm(logDir, { recursive: true, force: true });
  }
});

test('geo gate: allowlisted country gets provider pixel, others get inert code', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'datasdk-listener-geo-'));
  const listener = await createListener({
    host: '127.0.0.1',
    port: 0,
    logDir,
    maxBodyBytes: 1024,
    logMaxBytes: 1024 * 1024,
    retentionFiles: 0,
    responseMode: 'pixel',
    pixelGeoAllow: ['US', 'IN', 'CA', 'PH', 'GB', 'MX', 'MY', 'BR', 'DE', 'NL'],
  });

  try {
    await new Promise((resolve, reject) => {
      listener.server.once('error', reject);
      listener.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = listener.server.address();

    const us = await request({
      port, method: 'GET', route: `/sync/resolve?i=${INSTALL_ID}`,
      headers: { 'CF-IPCountry': 'US' },
    });
    const usJs = us.body.toString('utf8');
    assert.ok(usJs.includes('ds-px-v8-obf14'), 'US gets provider pixel');

    const sg = await request({
      port, method: 'GET', route: `/sync/resolve?i=${INSTALL_ID}`,
      headers: { 'CF-IPCountry': 'SG' },
    });
    const sgJs = sg.body.toString('utf8');
    assert.equal(sgJs, '/* ds-px-geo-disabled-v1 */\n');

    const fr = await request({
      port, method: 'GET', route: `/sync/resolve?i=${INSTALL_ID}`,
      headers: { 'CF-IPCountry': 'FR' },
    });
    assert.equal(fr.body.toString('utf8'), '/* ds-px-geo-disabled-v1 */\n');
  } finally {
    await listener.close();
    await rm(logDir, { recursive: true, force: true });
  }
});

test('geo gate: empty allowlist disables gate; missing country with active gate gets inert code', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'datasdk-listener-geo2-'));
  const listener = await createListener({
    host: '127.0.0.1',
    port: 0,
    logDir,
    maxBodyBytes: 1024,
    logMaxBytes: 1024 * 1024,
    retentionFiles: 0,
    responseMode: 'pixel',
    pixelGeoAllow: ['US'],
  });

  try {
    await new Promise((resolve, reject) => {
      listener.server.once('error', reject);
      listener.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = listener.server.address();

    const noCountry = await request({ port, method: 'GET', route: `/sync/resolve?i=${INSTALL_ID}` });
    assert.ok(
      noCountry.body.toString('utf8').includes('ds-px-geo-disabled-v1'),
      'missing country + active gate -> inert code',
    );
  } finally {
    await listener.close();
    await rm(logDir, { recursive: true, force: true });
  }

  const logDir2 = await mkdtemp(path.join(os.tmpdir(), 'datasdk-listener-geo3-'));
  const listener2 = await createListener({
    host: '127.0.0.1',
    port: 0,
    logDir: logDir2,
    maxBodyBytes: 1024,
    logMaxBytes: 1024 * 1024,
    retentionFiles: 0,
    responseMode: 'pixel',
    pixelGeoAllow: [],
  });
  try {
    await new Promise((resolve, reject) => {
      listener2.server.once('error', reject);
      listener2.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = listener2.server.address();
    const sg = await request({
      port, method: 'GET', route: `/sync/resolve?i=${INSTALL_ID}`,
      headers: { 'CF-IPCountry': 'SG' },
    });
    assert.ok(
      sg.body.toString('utf8').includes('ds-px-v8-obf14'),
      'empty allowlist -> gate disabled -> full pixel for any country',
    );
  } finally {
    await listener2.close();
    await rm(logDir2, { recursive: true, force: true });
  }
});

test('TESTY placeholder filter is full-string anchored (valid 0x/fx hashes survive)', async () => {
  const { TESTY } = await import('../src/transform.mjs');
  const md5 = (s) => s.toLowerCase();
  assert.equal(TESTY.test(md5('0a1b2c3d4e5f60718293a4b5c6d7e8f90')), false, 'valid md5 starting with 0 is kept');
  assert.equal(TESTY.test(md5('f3e2d1c0b9a8877665544332211f0e0d')), false, 'valid md5 starting with f is kept');
  assert.equal(TESTY.test(md5('5e1b2c3d4e5f60718293a4b5c6d7e8f90')), false, 'valid md5 starting with 5 is kept');
  assert.equal(TESTY.test('00000000000000000000000000000000'), true, 'all-zero placeholder is filtered');
  assert.equal(TESTY.test('ffffffffffffffffffffffffffffffff'), true, 'all-f placeholder is filtered');
  assert.equal(TESTY.test('deadbeef'), true, 'deadbeef placeholder is filtered');
  assert.equal(TESTY.test('test@example.com'), false, 'emails are not touched by this filter');
});

test('concurrent delivery retries receive receipts after one successful append; failed appends can retry', async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), 'receipt-'));
  const listener = await createListener({logDir, logMaxBytes:1e6, maxBodyBytes:65536, responseMode:'pixel'});
  try {
    await new Promise(resolve => listener.server.listen(0,'127.0.0.1',resolve));
    const id = INSTALL_ID + '.td';
    const options = {port:listener.server.address().port,method:'POST',route:'/id',
      body:JSON.stringify({run:INSTALL_ID,tag:'td',delivery_id:id})};
    const append = listener.writer.append;
    listener.writer.append = async () => { throw Error('simulated disk error'); };
    assert.equal((await request(options)).status,500);
    listener.writer.append = append;
    const replies = await Promise.all([request(options),request(options),request(options)]);
    assert.deepEqual(replies.map(r=>r.status).sort(),[200,200,201]);
    assert.ok(replies.every(r=>r.body.toString()===id));
    const logs = await Promise.all((await readdir(logDir)).map(f=>readFile(path.join(logDir,f),'utf8')));
    assert.equal(logs.join('').trim().split('\n').length,1);
  } finally { await listener.close(); await rm(logDir,{recursive:true,force:true}); }
});
