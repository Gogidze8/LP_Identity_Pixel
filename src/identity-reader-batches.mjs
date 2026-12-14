// Integration helper for the downstream reader. No connection/credentials,
// grants, cursor writes or database settings are owned by this module.
const keyOf = value => JSON.stringify([value.source, value.source_result_id]);
const quote = value => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

function keysOnly(values) {
  if (!Array.isArray(values) || values.length > 10000) throw new Error('Expected at most 10000 identity keys');
  const keys = new Map();
  for (const value of values) {
    if (!value || typeof value.source !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.source)
      || typeof value.source_result_id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(value.source_result_id)) throw new Error('Invalid identity key');
    const key = { source: value.source, source_result_id: value.source_result_id };
    keys.set(keyOf(key), key);
  }
  return [...keys.values()];
}

export function identityKeyPredicate(values) {
  const keys = keysOnly(values), sources = new Map();
  for (const key of keys) {
    if (!sources.has(key.source)) sources.set(key.source, []);
    sources.get(key.source).push(key.source_result_id);
  }
  if (!keys.length) return '0';
  return [...sources].map(([source, ids]) => `(source=${quote(source)} AND source_result_id IN (${ids.map(quote).join(',')}))`).join(' OR ');
}

export function scanLimitError(error) {
  return [158, 307].includes(Number(error?.code))
    || /Code:\s*(?:158|307)\b|\bTOO_MANY_(?:ROWS_OR_BYTES|ROWS|BYTES)\b/.test(String(error?.message || ''));
}

export async function readIdentityBatches(values, read, { batchSize = 64, concurrency = 2, minimumBatch = 8 } = {}) {
  if (typeof read !== 'function' || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 64
    || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 2
    || !Number.isSafeInteger(minimumBatch) || minimumBatch < 1 || minimumBatch > batchSize) throw new Error('Invalid identity reader bounds');
  const keys = keysOnly(values), batches = [];
  for (let at = 0; at < keys.length; at += batchSize) batches.push(keys.slice(at, at + batchSize));
  let cursor = 0, failure = null;
  const results = new Map();
  const readOne = async batch => {
    let rows;
    try { rows = await read(batch, identityKeyPredicate(batch)); }
    catch (error) {
      if (!scanLimitError(error) || batch.length <= minimumBatch) throw error;
      const middle = Math.ceil(batch.length / 2);
      await readOne(batch.slice(0, middle));
      await readOne(batch.slice(middle));
      return;
    }
    if (!Array.isArray(rows)) throw new Error('Incomplete identity response');
    const expected = new Set(batch.map(keyOf)), got = new Set();
    for (const row of rows) {
      const key = keyOf(row);
      if (!expected.has(key) || got.has(key)) throw new Error('Unexpected or duplicate identity response');
      got.add(key);
    }
    if (got.size !== expected.size) throw new Error('Incomplete identity response; cursor must not advance');
    for (const row of rows) results.set(keyOf(row), row);
  };
  const worker = async () => {
    while (!failure && cursor < batches.length) {
      const batch = batches[cursor++];
      try { await readOne(batch); } catch (error) { failure ||= error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
  if (failure) throw failure;
  return keys.map(key => results.get(keyOf(key)));
}
