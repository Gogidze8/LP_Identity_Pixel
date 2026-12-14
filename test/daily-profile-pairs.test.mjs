import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { createDailyPairs, dailyProfileScope, dailyProfileSources, lookupDailyProfiles } from '../src/daily-profile-pairs.mjs';
import { getExisting, lookupPrimary, readConfig, resolveWindow } from '../src/identity-enrich.mjs';
import { deriveEmailHashes } from '../src/identity-enrich-core.mjs';
import { resultDecision } from '../src/identity-change-feed.mjs';

const revision = 'a'.repeat(64), generation = 'b'.repeat(64);
const digest = value => createHash('sha256').update(value).digest('hex');
const keys = ['0'.repeat(64), '1'.repeat(62) + '00', 'f'.repeat(64)];
const unknown = '1'.repeat(62) + '01';
const daily = { backfill: true, backfillCycle: 'daily:2026-12-14', backfillSource: 'observations', refreshUnmatched: true };

test('pair reuse has a strict daily scope and fixed source columns', () => {
  assert.equal(dailyProfileScope(daily), true);
  for (const change of [{ backfill: false }, { refresh: true }, { refreshUnmatched: false },
    { backfillCycle: 'request:abc' }, { backfillSource: 'results' }, { backfillHashTable: 'fixture.hashes' }]) {
    assert.equal(dailyProfileScope({ ...daily, ...change }), false);
  }
  const p = { database_name: 'default', table_name: 'elixir_profile_serving_current', hash_type: 'sha256', hash_column: 'hem' };
  const f = { database_name: 'Production_Tables', table_name: 'elixir_flat', hash_type: 'sha256', hash_column: 'sha256_lc_hem' };
  assert.equal(dailyProfileSources(p, f), true);
  assert.equal(dailyProfileSources(p, { ...f, hash_column: 'other' }), false);
  assert.equal(dailyProfileSources({ ...p, table_name: 'new' }, f), false);
  assert.equal(dailyProfileSources(p, undefined), false);
});

test('only stable graph generations permit reuse, with fresh reads on any change', async () => {
  const full = [...keys];
  const unchanged = async () => [{ generation }];
  for (const unstable of [async () => [], async () => [{ generation: '' }],
    async () => [{ generation }, { generation }], async () => [{ generation: revision }],
    async () => { throw Error('unavailable'); }]) {
    for (const changeDuringRead of [false, true]) {
      const pairs = createDailyPairs(revision);
      const calls = [];
      const read = async ids => {
        calls.push(ids);
        return [new Map(ids.map(k => [k, { hem: k, version: calls.length }])),
          new Map(ids.map(k => [k, { sha256_lc_hem: k }]))];
      };
      await lookupDailyProfiles([keys[0]], pairs, unchanged, read, {});
      let count = 0;
      const stats = {};
      const result = await lookupDailyProfiles(full, pairs,
        async () => ++count === 1 && changeDuringRead ? unchanged() : unstable(), read, stats);
      assert.deepEqual(calls, changeDuringRead ? [[keys[0]], full.slice(1), full] : [[keys[0]], full]);
      assert.equal(result[0].get(keys[0]).version, calls.length);
      assert.ok(pairs.disabled);
      assert.equal(pairs.pairs.size, 0);
      assert.deepEqual(stats, { graph_pair_fallback: 1 });
      await lookupDailyProfiles(full, pairs, unchanged, read, stats);
      assert.deepEqual(calls.at(-1), full);
    }
  }
});

test('expired or missing sources and failed profile reads cannot skip a lookup', async () => {
  let checked = 0;
  const fingerprint = async () => { checked++; return [{ generation }]; };
  const failed = async () => { throw Error('actual lookup failed'); };
  assert.equal(createDailyPairs('wrong'), null);
  await assert.rejects(lookupDailyProfiles(keys, null, fingerprint, failed, {}), /actual lookup failed/);
  assert.equal(checked, 0);
  const pairs = createDailyPairs(revision);
  await assert.rejects(lookupDailyProfiles(keys, pairs, fingerprint, failed, {}), /actual lookup failed/);
  assert.equal(checked, 1);
  assert.equal(pairs.pairs.size, 0);
  await assert.rejects(lookupDailyProfiles(keys, pairs, async () => [], failed, {}), /actual lookup failed/);
  assert.ok(pairs.disabled);
});

test('only forced rechecks can omit prior check metadata, never latest result versions', async () => {
  const config = { changeFeedEnabled: true, resultTable: 'pixel.identity_results_v1' };
  for (const options of [daily, { refresh: true }, {}]) {
    const calls = [];
    const existing = await getExisting([{ sourceResultId: unknown }], config, async sql => {
      calls.push(sql);
      return sql.includes('identity_results_v1') ? [{ source_result_id: unknown, result_version: '123' }] : [];
    }, options);
    assert.equal(existing.get(unknown).result_version, '123');
    assert.match(calls[0], /identity_results_v1 FINAL/);
    assert.equal(calls.length, options.refreshUnmatched || options.refresh ? 1 : 2);
  }
});

test('only single exact pairs can be reused in the same process, and only while both checks agree', async () => {
  const cache = createDailyPairs(revision);
  const [paired, single, duplicate, noHit, mismatch] = ['p', 's', 'd', 'n', 'm'].map(digest);
  const batch = [paired, single, duplicate, noHit, mismatch];
  const calls = [];
  const read = async (ids, duplicates) => {
    calls.push(ids);
    duplicates?.add(duplicate);
    const primary = new Map(), flat = new Map();
    for (const id of ids) {
      if (id === noHit) continue;
      primary.set(id, { hem: id, email: 'before@example.invalid' });
      if (id !== single) flat.set(id, { sha256_lc_hem: id === mismatch ? noHit : id });
    }
    return [primary, flat];
  };
  const stable = async () => [{ generation }];
  const stats = {};
  const [first] = await lookupDailyProfiles(batch, cache, stable, read, stats);
  assert.deepEqual([...cache.pairs.keys()], [paired]);
  first.get(paired).email = 'later@example.invalid';
  const [second] = await lookupDailyProfiles(batch, cache, stable, read, stats);
  assert.equal(second.get(paired).email, 'before@example.invalid');
  assert.deepEqual(calls[1], [single, duplicate, noHit, mismatch]);
  assert.equal(stats.graph_reused, 1);
  let step = 0;
  await lookupDailyProfiles(batch, cache, async () => ++step === 1 ? stable() : [], read, stats);
  assert.deepEqual(calls.at(-1), batch);
  assert.equal(stats.graph_pair_fallback, 1);
  await lookupDailyProfiles(batch, cache, async () => { throw Error('unavailable'); }, read, stats);
  assert.deepEqual(calls.at(-1), batch);
  assert.equal(stats.graph_pair_fallback, 1);
  const fresh = createDailyPairs(revision);
  assert.equal(fresh.pairs.size, 0);
});

test('the pair store enforces both caps and always returns the current page', async () => {
  for (const [n, size, expected] of [[10001, 1, 10000], [1000, 16384, 1000]]) {
    const cache = createDailyPairs(revision);
    const requested = Array.from({ length: n }, (_, i) => digest('pair' + i));
    const text = 'x'.repeat(size);
    const read = async ids => [new Map(ids.map(k => [k, { hem: k, text }])),
      new Map(ids.map(k => [k, { sha256_lc_hem: k }]))];
    const [results] = await lookupDailyProfiles(requested, cache, async () => [{ generation }], read, {});
    assert.equal(results.size, requested.length);
    assert.equal(cache.pairs.size, expected);
    assert.ok(cache.bytes <= 16 * 1024 * 1024);
    if (size > 1) {
      const more = requested.slice(0, 100).map(k => digest(k));
      await lookupDailyProfiles(more, cache, async () => [{ generation }], read, {});
      assert.ok(cache.pairs.size < n + more.length && cache.bytes <= 16 * 1024 * 1024);
    }
  }
});

test('a second primary row vetoes reuse while retaining the latest best match', async () => {
  const duplicates = new Set();
  const source = { database_name: 'fixture', table_name: 'people', source_name: 'test',
    hash_key_column: 'hem_hash', hash_column: 'hem' };
  const got = await lookupPrimary([unknown], source, {}, async sql => {
    assert.match(sql, /ORDER BY hem, updated_at DESC\s+LIMIT 2 BY hem/);
    return [{ hem: unknown, email: 'latest' }, { hem: unknown, email: 'prior' }];
  }, duplicates);
  assert.equal(got.get(unknown).email, 'latest');
  assert.ok(duplicates.has(unknown));
  await lookupPrimary([unknown], source, {}, async sql => {
    assert.match(sql, /LIMIT 1 BY hem/);
    return [];
  });
});

test('mixed daily page preserves changes, first metadata, imports, ambiguity and acknowledged checks', async t => {
  const people = ['profile', 'supplement', 'fallback', 'miss', 'import', 'ambiguous', 'unknown'].map(key => {
    const email = key + '@example.invalid';
    return { key, email, ...deriveEmailHashes(email) };
  });
  const [p, f, fallback, miss, imported, ambiguous, unknownPerson] = people;
  const absent = [fallback, miss, imported].map(row => row.sha256_lc_hem).sort();
  const cache = createDailyPairs(revision);
  const registry = [
    { source_name: 'primary', source_role: 'primary', database_name: 'default', table_name: 'elixir_profile_serving_current',
      hash_column: 'hem', hash_type: 'sha256', hash_key_column: 'hem_hash' },
    { source_name: 'supplement', source_role: 'supplement', database_name: 'Production_Tables', table_name: 'elixir_flat',
      hash_column: 'sha256_lc_hem', hash_type: 'sha256' },
    { source_name: 'verified', source_role: 'fallback', database_name: 'fixture', table_name: 'fallback',
      hash_column: 'sha256_lc_hem', email_column: 'email', hash_type: 'sha256', hash_encoding: 'lower_hex' },
  ];
  const install = '5d81440d-520a-48e0-966f-ffa240bcb832';
  async function* observations() {
    for (const person of people) {
      const md5 = [fallback, imported, ambiguous].includes(person);
      yield { source_pixel_id: install, pppid: person.key, input_hash_type: md5 ? 'md5' : 'sha256',
        input_hash: md5 ? person.md5_lc_hem : person.sha256_lc_hem, observed_at: '2026-12-12 00:00:00.000',
        custom_params: '{"first":"preserve"}' };
    }
  }
  let prior = [], updates, checks, queries, includeImport, version, mode;
  const server = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const sql = new URL(req.url, 'http://fixture').searchParams.get('query') || body;
      queries.push(sql);
      let rows = [];
      if (sql.includes('identity_profile_generation_v1')) {
        version++;
        rows = [{ generation: mode === 'rotated' && version > 1 ? revision : generation }];
      } else if (sql.startsWith('INSERT INTO pixel.identity_resolution_checks_v1')) {
        if (mode === 'check-error') { res.writeHead(500); res.end('failed check'); return; }
        checks.push(...body.trim().split('\n').map(JSON.parse));
      } else if (sql.includes('FROM pixel.identity_results_v1')) {
        rows = prior.filter(r => sql.includes(r.source_result_id));
      } else if (sql.includes('canonical_sha256s')) {
        rows = [fallback, imported, ambiguous].map(row => ({
          input_hash: row.md5_lc_hem, canonical_sha256s: row === ambiguous
            ? [row.sha256_lc_hem, p.sha256_lc_hem] : [row.sha256_lc_hem],
        }));
      } else if (sql.includes('FROM default.elixir_profile_serving_current')) {
        if (sql.includes(p.sha256_lc_hem)) rows.push({ hem: p.sha256_lc_hem, email: p.email, profile_pid_all: '1'.repeat(32) });
        if (sql.includes(unknownPerson.sha256_lc_hem)) rows.push({ hem: unknownPerson.sha256_lc_hem, email: unknownPerson.email });
        if (mode === 'rotated' && sql.includes(miss.sha256_lc_hem)) {
          rows.push({ hem: miss.sha256_lc_hem, email: miss.email, profile_pid_all: '3'.repeat(32) });
        }
      } else if (sql.includes('FROM Production_Tables.elixir_flat')) {
        if (sql.includes(f.sha256_lc_hem)) rows.push({ sha256_lc_hem: f.sha256_lc_hem, email: f.email, profile_pid_all: '2'.repeat(32) });
        if (sql.includes(unknownPerson.sha256_lc_hem)) rows.push({ sha256_lc_hem: unknownPerson.sha256_lc_hem, email: unknownPerson.email });
      } else if (sql.includes('FROM fixture.fallback')) {
        rows = (includeImport ? [fallback, imported] : [fallback]).filter(r => sql.includes(r.sha256_lc_hem))
          .map(r => ({ matched_hash: r.sha256_lc_hem, email: r.email }));
      } else if (sql.includes('FROM pixel_identity.rktad_sync_hit_events_all')) {
        rows = people.map(r => ({ correlation_key: install + ':' + r.key, loader_observed_at: '2026-12-11 23:59:59.000' }));
      }
      res.end(rows.map(r => JSON.stringify(r) + '\n').join(''));
    } catch { res.writeHead(500); res.end('fixture error'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const run = async (enabled, kind) => {
    updates = []; checks = []; queries = []; version = 0; mode = kind; includeImport = kind === 'import';
    const stats = await resolveWindow(daily, { ...readConfig({}), sourceUrl: endpoint, hostHttpUrl: endpoint,
      changeFeedEnabled: true, referenceRevision: revision, dailyProfilePairs: enabled ? cache : null,
      feedPublisher: { publish: async changes => { updates.push(...changes); } } }, registry, { rows: observations });
    const decisions = updates.map(resultDecision);
    return { stats, decisions, updates, checks: checks.map(r => r.source_result_id), queries };
  };
  const full = await run(false, 'initial');
  const fast = await run(true, 'initial');
  assert.deepEqual(fast.decisions, full.decisions);
  assert.deepEqual(fast.checks, full.checks);
  assert.equal(fast.stats.graph_reused, 0);
  assert.equal(fast.stats.errors, 1);
  assert.equal(fast.updates.find(row => row.pppid === ambiguous.key).error_code, 'ambiguous_md5_bridge');
  assert.equal(fast.updates.find(row => row.pppid === fallback.key).payload.email, fallback.email);
  const graphReads = fast.queries.filter(q => /FROM (default.elixir_profile_serving_current|Production_Tables.elixir_flat)/.test(q));
  assert.equal(graphReads.length, 2);
  for (const query of graphReads) {
    for (const absentHash of absent) assert.ok(query.includes(absentHash));
    assert.ok(query.includes(unknownPerson.sha256_lc_hem));
  }
  prior = full.updates.map(r => ({ ...r, custom_params_json: JSON.stringify(r.custom_params) }));
  for (const kind of ['quiet', 'import', 'rotated']) {
    const base = await run(false, kind);
    const cached = await run(true, kind);
    assert.deepEqual(cached.decisions, base.decisions);
    assert.deepEqual(cached.checks, base.checks);
    if (kind !== 'rotated') assert.equal(cached.stats.graph_reused, 1);
    assert.equal(cached.checks.length, people.length - 2);
    assert.equal(cached.updates.length, kind === 'quiet' ? 0 : 1);
    if (kind === 'import') {
      assert.equal(cached.updates[0].payload.email, imported.email);
      assert.deepEqual(cached.updates[0].custom_params, { first: 'preserve' });
    }
    if (kind === 'rotated') assert.equal(cached.updates[0].profile_pid_all, '3'.repeat(32));
  }
  await assert.rejects(run(true, 'check-error'), /ClickHouse 500/);
});
