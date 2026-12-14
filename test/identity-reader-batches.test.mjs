import assert from 'node:assert/strict';
import test from 'node:test';
import { readIdentityBatches, identityKeyPredicate, scanLimitError } from '../src/identity-reader-batches.mjs';
const keys = length => Array.from({ length }, (_, i) => ({ source: 'rktad', source_result_id: i.toString(16).padStart(64, '0') }));

test('1000 keys return once in caller order with bounded batches and concurrency', async () => {
  const values = keys(1000);let active = 0, peak = 0, requests = 0;
  const rows = await readIdentityBatches(values, async (batch, predicate) => {
    assert.ok(batch.length <= 64);assert.match(predicate, /source='rktad'/);
    peak = Math.max(peak, ++active);requests++;
    await new Promise(resolve => setImmediate(resolve));active--;
    return batch.toReversed().map(value => ({ ...value, payload: { resolved: true } }));
  });
  assert.deepEqual(rows.map(row => row.source_result_id), values.map(row => row.source_result_id));
  assert.equal(requests, 16);assert.equal(peak, 2);
});
test('read limit errors split within the same bounded workers; all identities survive', async () => {
  let requests = 0;
  const rows = await readIdentityBatches(keys(128), async batch => {
    requests++;
    if (batch.length > 8) throw Object.assign(new Error('Code: 307. scan limit'), { code: 307 });
    return batch;
  });
  assert.equal(rows.length, 128);assert.equal(requests, 30);
});
test('auth, timeout, corrupt and partial responses fail without returning partial success', async () => {
  for (const result of ['auth', 'timeout', 'partial', 'duplicate', 'unexpected', 'corrupt']) {
    let requests = 0;
    await assert.rejects(readIdentityBatches(keys(1000), async batch => {
      requests++;
      if (result === 'auth' || result === 'timeout') throw Object.assign(new Error(result), { code: result === 'auth' ? 516 : 159 });
      if (result === 'partial') return batch.slice(1);
      if (result === 'duplicate') return [...batch, batch[0]];
      if (result === 'unexpected') return [...batch.slice(1), { source: 'other', source_result_id: 'not-requested' }];
      return null;
    }));
    assert.ok(requests <= 2, result);
  }
});
test('terminal read-limit failure waits for active work then rejects the whole request', async () => {
  let active = 0;
  await assert.rejects(readIdentityBatches(keys(128), async batch => {
    active++;
    await new Promise(resolve => setImmediate(resolve));active--;
    throw Object.assign(new Error('scan'), { code: 307 });
  }), /scan/);
  assert.equal(active, 0);
});
test('composite key deduplication retains distinct sources without cross-source matches', async () => {
  const same = keys(1)[0], other = { ...same, source: 'other' };
  const rows = await readIdentityBatches([same, same, other], async batch => batch);
  assert.equal(rows.length, 2);assert.deepEqual(rows, [same, other]);
  const sql = identityKeyPredicate([same, other]);assert.match(sql, /source='rktad'/);assert.match(sql, /source='other'/);
});
test('empty inputs make no request; unsafe keys and unbounded settings are rejected', async () => {
  assert.deepEqual(await readIdentityBatches([], async () => assert.fail()), []);
  assert.throws(() => identityKeyPredicate([{ source: "x' OR 1=1", source_result_id: 'a' }]), /Invalid/);
  await assert.rejects(readIdentityBatches(keys(1), async batch => batch, { concurrency: 3 }), /bounds/);
  await assert.rejects(readIdentityBatches(keys(1), async batch => batch, { batchSize: 1000 }), /bounds/);
  assert.equal(scanLimitError({ message: 'Code: 307. too much data' }), true);
  assert.equal(scanLimitError({ message: '307 requests completed' }), false);
});

test('reader splits on both deployed scan limits and rejects unrelated exceptions', async () => {
  for (const error of [{ code: 158 }, { message: 'Code: 158. TOO_MANY_ROWS' }, { message: 'TOO_MANY_BYTES' }]) {
    const calls = [];
    const result = await readIdentityBatches(keys(32), async batch => {
      calls.push(batch.length);
      if (batch.length > 16) throw error;
      return [...batch].reverse();
    });
    assert.deepEqual(calls, [32, 16, 16]);
    assert.deepEqual(result, keys(32));
  }
  for (const message of ['158 requests', 'Code: 1580', 'Code: 241. MEMORY_LIMIT_EXCEEDED', 'TOO_MANY_ROWS_TO_SORT']) {
    assert.equal(scanLimitError({ message }), false);
  }
});
