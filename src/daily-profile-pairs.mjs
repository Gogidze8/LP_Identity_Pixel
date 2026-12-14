const HEX = /^[0-9a-f]{64}$/;
const MAX_REUSED_KEYS = 10_000;
const MAX_REUSED_BYTES = 16 * 1024 * 1024;

export function dailyProfileScope(options) {
  return Boolean(options.backfill && options.backfillSource === 'observations'
    && /^daily:\d{4}-\d\d-\d\d$/.test(options.backfillCycle || '')
    && options.refreshUnmatched && !options.refresh && !options.backfillHashTable);
}

// The generation view fingerprints only these physical inputs and columns.
export function dailyProfileSources(primary, supplement) {
  return primary?.database_name === 'default' && primary.table_name === 'elixir_profile_serving_current'
    && primary.hash_column === 'hem' && primary.hash_type === 'sha256'
    && supplement?.database_name === 'Production_Tables' && supplement.table_name === 'elixir_flat'
    && supplement.hash_column === 'sha256_lc_hem' && supplement.hash_type === 'sha256';
}

// One CLI process handles one short slice of the daily backlog. The map is
// never persisted or shared with a new slice, another revision or live work.
export function createDailyPairs(revision) {
  if (!HEX.test(revision)) return null;
  return { revision, generation: null, pairs: new Map(), bytes: 0, disabled: false };
}

function rememberPairs(cache, keys, [primary, flat], duplicates) {
  for (const key of keys) {
    if (cache.pairs.size >= MAX_REUSED_KEYS || cache.bytes >= MAX_REUSED_BYTES) break;
    const p = primary.get(key), f = flat.get(key);
    if (!HEX.test(key) || duplicates.has(key) || p?.hem !== key || f?.sha256_lc_hem !== key) continue;
    // Serialize the original values before page processing can change them.
    const pair = Buffer.from(JSON.stringify([p, f]));
    if (pair.length > MAX_REUSED_BYTES - cache.bytes) continue;
    cache.pairs.set(key, pair);
    cache.bytes += pair.length;
  }
}

// Reuse only a single exact row from BOTH sources. Always read every miss,
// partial or ambiguous match. The MD5 bridge and all downstream lookups still
// run. A real lookup error must propagate to the original checkpoint boundary.
export async function lookupDailyProfiles(hashes, cache, readGeneration, lookup, stats) {
  if (!cache || cache.disabled || !hashes.length) return lookup(hashes);
  async function current() {
    try {
      const rows = await readGeneration();
      if (rows.length !== 1 || !HEX.test(rows[0].generation)) return false;
      cache.generation ??= rows[0].generation;
      return rows[0].generation === cache.generation;
    } catch { return false; }
  }
  function fullRead() {
    cache.pairs.clear();
    cache.bytes = 0;
    cache.disabled = true;
    stats.graph_pair_fallback = (stats.graph_pair_fallback || 0) + 1;
    return lookup(hashes);
  }
  if (!await current()) return fullRead();
  const needed = hashes.filter(hash => !cache.pairs.has(hash));
  const duplicates = new Set();
  const result = await lookup(needed, duplicates);
  if (!await current()) return fullRead();
  for (const key of hashes) {
    const pair = cache.pairs.get(key);
    if (!pair) continue;
    const [primary, flat] = JSON.parse(pair.toString('utf8'));
    result[0].set(key, primary);
    result[1].set(key, flat);
  }
  stats.graph_reused = (stats.graph_reused || 0) + hashes.length - needed.length;
  rememberPairs(cache, needed, result, duplicates);
  return result;
}
