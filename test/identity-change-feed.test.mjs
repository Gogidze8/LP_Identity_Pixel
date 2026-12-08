import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { changedResults, createFeedPublisher, publicationTime, resolutionRevision, resultDecision } from '../src/identity-change-feed.mjs';
import { getExisting, hydrateExistingDecisions, persistResolvedRows, readConfig, resultRow, setResultVersionFloor, shouldSkip } from '../src/identity-enrich.mjs';

const BASE = 1794300000000000n;

test('corrected lookup algorithms invalidate misses cached under the prior algorithm', () => {
  const snapshot='a'.repeat(64),registry=[];
  const legacy=createHash('sha256').update(JSON.stringify([snapshot,registry])).digest('hex');
  const current=resolutionRevision(snapshot,registry);
  assert.notEqual(current,legacy);
  assert.equal(shouldSkip({status:'not_found',reference_revision:legacy,updated_at:'2026-11-10 10:00:00'},
    {},{changeFeedEnabled:true,referenceRevision:current}),false);
});

test('cached decisions and new IDs do not require existing payload hydration', async () => {
  const candidates=['a','b','c'].map(value=>({sourceResultId:value.repeat(64)}));
  const config={resultTable:'pixel.identity_results_v1',changeFeedEnabled:true,referenceRevision:'d'.repeat(64)};
  let reads=0;
  const existing=await getExisting(candidates,config,async sql=>{
    reads++;
    if(reads===1){
      assert.ok(!sql.includes('payload'));
      return [{source_result_id:candidates[0].sourceResultId,status:'success',updated_at:'2026-11-10 10:00:00',result_version:'1'},
        {source_result_id:candidates[1].sourceResultId,status:'not_found',updated_at:'2026-11-10 10:00:00',result_version:'2'}];
    }
    return [{source_result_id:candidates[1].sourceResultId,checked_at:'2026-11-10 11:00:00',reference_revision:config.referenceRevision}];
  });
  const unresolved=candidates.filter(candidate=>!shouldSkip(existing.get(candidate.sourceResultId),{},config));
  assert.deepEqual(unresolved,[candidates[2]]);
  await hydrateExistingDecisions(unresolved,existing,config,async()=>{throw new Error('Unexpected payload read');});
  assert.equal(reads,2);
});

test('decision hydration preserves cache clocks and the complete prior payload', async () => {
  const id='a'.repeat(64),revision='c'.repeat(64);
  const existing=new Map([[id,{source_result_id:id,result_version:'3',updated_at:'2026-11-10 11:00:00',reference_revision:revision}]]);
  await hydrateExistingDecisions([{sourceResultId:id},{sourceResultId:'b'.repeat(64)}],existing,
    {changeFeedEnabled:true,resultTable:'pixel.identity_results_v1'},async()=>[
      {source_result_id:id,result_version:'3',updated_at:'2026-11-10 10:00:00',status:'not_found',payload_json:'{"resolved":false}'}]);
  assert.equal(existing.get(id).updated_at,'2026-11-10 11:00:00');
  assert.equal(existing.get(id).reference_revision,revision);
  assert.equal(existing.get(id).payload_json,'{"resolved":false}');
});

test('missing or concurrently changed prior decisions fail before publication', async () => {
  const id='a'.repeat(64);
  for(const rows of [[],[{source_result_id:id,result_version:'4'}]]){
    const existing=new Map([[id,{source_result_id:id,result_version:'3'}]]);
    await assert.rejects(hydrateExistingDecisions([{sourceResultId:id}],existing,
      {changeFeedEnabled:true,resultTable:'pixel.identity_results_v1'},async()=>rows),/changed during batch hydration/);
    assert.equal(existing.get(id).result_version,'3');
  }
});
function row(offset = 1n, values = {}) {
  const version = String(BASE + offset);
  return { source: 'rktad', source_result_id: 'a'.repeat(64),
    source_pixel_id: '10000000-0000-4000-8000-000000000001', pppid: 'fixture-page',
    status: 'not_found', canonical_sha256: null, profile_pid_all: null,
    observed_at: '2026-11-10 10:00:00.000', loader_observed_at: null, confidence: null,
    payload: { resolved: false, event_data: { static_params: { intid: 'fixture-page' } } },
    emitted_at: publicationTime(version), result_version: version, ...values };
}

test('unchanged negatives are suppressed without losing first negatives or later corrections', () => {
  const old = row(), fresh = row(2n);
  assert.equal(changedResults([fresh], new Map()).length, 1);
  assert.deepEqual(changedResults([fresh], new Map([[old.source_result_id, old]])), []);
  assert.equal(changedResults([row(3n, { status: 'success', canonical_sha256: 'b'.repeat(64) })],
    new Map([[old.source_result_id, old]])).length, 1);
  const success = row(4n, { status: 'success', canonical_sha256: 'b'.repeat(64) });
  assert.equal(changedResults([fresh], new Map([[success.source_result_id, success]])).length, 1);
});

test('decisions normalize stored dates, decimal confidence and JSON key ordering', () => {
  const first = row(1n, { confidence: 0.5, payload: { z: 1, a: { y: 2, b: null } } });
  const stored = { ...first, confidence: '0.5000', observed_at: '2026-11-10 10:00:00.000000',
    payload: undefined, payload_json: '{"a":{"b":null,"y":2},"z":1}', updated_at: 'later' };
  assert.equal(resultDecision(first), resultDecision(stored));
  for (const change of [{ pppid: 'other-page' }, { loader_observed_at: '2026-11-10 09:59:58.000' },
    { canonical_sha256: 'b'.repeat(64) }, { profile_pid_all: 'c'.repeat(32) },
    { payload: { z: 3 } }, { status: 'error', error_code: 'ambiguous_md5_bridge' }]) {
    assert.notEqual(resultDecision(first), resultDecision({ ...first, ...change }));
  }
});

test('re-resolved results compare equal to their ClickHouse JSON stored form', () => {
  const candidate = { source: 'rktad', sourceResultId: 'e'.repeat(64),
    sourcePixelId: '10000000-0000-4000-8000-000000000001', pppid: 'fixture-page',
    inputHashType: 'sha256', inputHash: 'b'.repeat(64), observedAt: '2026-10-25 00:04:21.933', customParams: {} };
  const stored = fresh => ({ ...fresh, payload: undefined, result_version: '1', emitted_at: 'earlier',
    // Exactly what ClickHouse 26.1 returns for this payload: the empty custom object is not stored.
    payload_json: JSON.stringify({ ...fresh.payload, event_data: { static_params: { intid: 'fixture-page',
      pid: '10000000-0000-4000-8000-000000000001' } } }) });
  const negative = resultRow(candidate, null, null, null, null, null, {}, null, null);
  assert.deepEqual(negative.payload.event_data.static_params.custom, {});
  assert.deepEqual(changedResults([negative], new Map([[candidate.sourceResultId, stored(negative)]])), []);
  const fallback = resultRow(candidate, null, null, null, null, { email: 'person@example.com', source: 'verified' }, {}, null, null);
  assert.deepEqual(changedResults([fallback], new Map([[candidate.sourceResultId, stored(fallback)]])), []);
  // Real changes still publish: negative to match, new custom association, nested null removal only.
  assert.equal(changedResults([fallback], new Map([[candidate.sourceResultId, stored(negative)]])).length, 1);
  const custom = resultRow({ ...candidate, customParams: { client: 'x' } }, null, null, null, null, null, {}, null, null);
  assert.equal(changedResults([custom], new Map([[candidate.sourceResultId, stored(negative)]])).length, 1);
  assert.equal(resultDecision({ ...negative, payload: { a: [null], b: [], c: '' } }),
    resultDecision({ ...negative, payload: undefined, payload_json: '{"a":[null],"b":[],"c":"","d":{"e":null}}' }));
  assert.notEqual(resultDecision({ ...negative, payload: { a: [] } }), resultDecision({ ...negative, payload: { a: [null] } }));
});

test('negative graph lookups are reused only for the exact verified reference revision', () => {
  const revision = 'a'.repeat(64);
  const config = { changeFeedEnabled: true, referenceRevision: revision, notFoundRetryHours: 24 };
  const negative = { status: 'not_found', reference_revision: revision, updated_at: '2020-01-01 00:00:00' };
  assert.equal(shouldSkip(negative, {}, config), true);
  assert.equal(shouldSkip(negative, {}, { ...config, referenceRevision: 'b'.repeat(64) }), false);
  assert.equal(shouldSkip(negative, { refresh: true }, config), false);
  assert.equal(shouldSkip({ ...negative, status: 'error' }, {}, config), false);
  assert.equal(shouldSkip(negative, {}, { ...config, referenceRevision: '' }), false);
  assert.equal(shouldSkip(null, {}, config), false);
  assert.throws(() => readConfig({ IDENTITY_REFERENCE_REVISION: 'invalid' }), /verified/);
  assert.notEqual(resolutionRevision(revision, [{ source: 'first' }]), resolutionRevision(revision, [{ source: 'second' }]));
  assert.notEqual(resolutionRevision(revision, []), resolutionRevision(revision, [], 'previous-rounded-primary'));
  assert.equal(resolutionRevision(revision, []), resolutionRevision(revision, []));
  assert.equal(resolutionRevision('', []), '');
});

test('unchanged publication suppression preserves durable-window accounting and separate lookup checks', async () => {
  const old = row(), fresh = row(2n);
  let published = [], checked = [];
  const config = { changeFeedEnabled: true, referenceRevision: 'a'.repeat(64),
    feedPublisher: { async publish(rows) { published.push(...rows); } } };
  const stats = { skipped: 0, inserted: 0 };
  const query = async (sql, _config, input) => {
    assert.match(sql, /INSERT INTO pixel.identity_resolution_checks_v1/);
    checked.push(...input.trim().split('\n').map(JSON.parse));
  };
  await persistResolvedRows([fresh], new Map([[old.source_result_id, old]]), config, {}, stats, query);
  assert.equal(stats.skipped + stats.inserted, 1);
  assert.equal(stats.unchanged, 1);
  assert.equal(published.length, 0);
  assert.equal(checked.length, 1);
  assert.equal(checked[0].reference_revision, config.referenceRevision);
  const newResult = row(3n, { source_result_id: 'b'.repeat(64) });
  await persistResolvedRows([newResult], new Map(), config, {}, stats, query);
  assert.equal(stats.skipped + stats.inserted, 2);
  assert.deepEqual(published, [newResult]);
});

test('unacknowledged publication and dry-run cannot advance lookup checks or inserted counters', async () => {
  let checks = 0;
  const stats = { skipped: 0, inserted: 0 };
  const config = { changeFeedEnabled: true, referenceRevision: '',
    feedPublisher: { async publish() { throw new Error('fixture publication failed'); } } };
  const query = async () => { checks++; };
  await assert.rejects(persistResolvedRows([row()], new Map(), config, {}, stats, query), /publication failed/);
  assert.equal(stats.inserted, 0);
  assert.equal(checks, 0);
  await persistResolvedRows([row()], new Map(), config, { dryRun: true }, stats, query);
  assert.equal(checks, 0);
  assert.equal(stats.inserted, 0);
});

async function fixture(t, fail = '') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'identity-outbox-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = new Map(), feed = new Map(), calls = [];
  let version = BASE, failed = false;
  const query = async (sql, input = '') => {
    if (sql.startsWith('SELECT version')) return JSON.stringify({ version: String(version) }) + '\n';
    if (sql.startsWith('SELECT toString(max(version))')) return '{"version":"0"}\n';
    const phase = sql.includes('INSERT INTO pixel.identity_changes') ? 'feed'
      : sql.includes('INSERT INTO pixel.identity_change_commits') ? 'commit' : 'base';
    calls.push(phase);
    const files = (await readdir(directory)).filter(x => x.endsWith('.json'));
    assert.equal(files.length, 1, 'durable outbox exists before the first database write');
    const saved = JSON.parse(await readFile(path.join(directory, files[0]), 'utf8'));
    assert.ok(saved.checksum);
    const rows = input.trim().split('\n').map(line => JSON.parse(line));
    if (phase === 'base') for (const r of rows) base.set(r.source_result_id, r);
    if (phase === 'feed') for (const r of rows) feed.set(r.emitted_at + ':' + r.source_result_id, r);
    if (phase === 'commit') version = BigInt(rows[0].version) > version ? BigInt(rows[0].version) : version;
    // The server can commit a write even when its acknowledgement is lost.
    if (fail === phase && !failed) { failed = true; throw new Error('fixture acknowledgement lost'); }
    return '';
  };
  const options = { directory, resultTable: 'pixel.identity_results_v1', query };
  return { directory, base, feed, calls, publisher: createFeedPublisher(options), options,
    committed: () => version };
}

for (const phase of ['base', 'feed', 'commit']) {
  test(`restart after an ambiguous ${phase} acknowledgement replays exact rows before advancing`, async t => {
    const f = await fixture(t, phase), r = row();
    await f.publisher.initialize();
    await assert.rejects(f.publisher.publish([r]), /acknowledgement lost/);
    assert.equal((await readdir(f.directory)).filter(x => x.endsWith('.json')).length, 1);
    if (phase !== 'commit') assert.equal(f.committed(), BASE);
    await assert.rejects(f.publisher.publish([row(2n)]), /not ready/);
    const recovered = createFeedPublisher(f.options);
    assert.equal(await recovered.initialize(), BASE + 1n);
    assert.equal(f.base.size, 1);
    assert.equal(f.feed.size, 1);
    assert.deepEqual(f.base.get(r.source_result_id), r);
    assert.deepEqual(await readdir(f.directory), []);
    await recovered.publish([row(2n)]);
    assert.equal(f.committed(), BASE + 2n);
    assert.equal(f.feed.size, 2);
  });
}

test('frontier advances only after base and feed acknowledgement; empty batches do nothing', async t => {
  const f = await fixture(t);
  await f.publisher.initialize();
  await f.publisher.publish([]);
  assert.deepEqual(f.calls, []);
  await f.publisher.publish([row()]);
  assert.deepEqual(f.calls, ['base', 'feed', 'commit']);
  await assert.rejects(f.publisher.publish([row()]), /regressed/);
});

test('oversized configuration is rejected before a worker can create an unreplayable outbox', () => {
  assert.throws(() => readConfig({ IDENTITY_CHANGE_FEED_ENABLED: '1', IDENTITY_BATCH_SIZE: '10001' }), /at most 10000/);
  assert.equal(readConfig({ IDENTITY_CHANGE_FEED_ENABLED: '1', IDENTITY_BATCH_SIZE: '10000' }).batchSize, 10000);
  assert.equal(readConfig({ IDENTITY_BATCH_SIZE: '10001' }).batchSize, 10001);
});

test('oversized direct publication leaves no durable batch and the publisher remains usable', async t => {
  const f = await fixture(t);
  await f.publisher.initialize();
  await assert.rejects(f.publisher.publish(Array(10001).fill(row())), /batch size/);
  assert.deepEqual(await readdir(f.directory), []);
  assert.deepEqual(f.calls, []);
  await f.publisher.publish([row()]);
  assert.equal(f.committed(), BASE + 1n);
});

test('restart also advances beyond persisted lookup-check versions after a clock rollback or restore', async t => {
  const f = await fixture(t);
  const latestCheck = BASE + 1000n;
  const publisher = createFeedPublisher({ ...f.options, query: (sql, input) => sql.startsWith('SELECT toString(max(version))')
    ? Promise.resolve(JSON.stringify({ version: String(latestCheck) }) + '\n') : f.options.query(sql, input) });
  assert.equal(await publisher.initialize(), latestCheck);
  await assert.rejects(publisher.publish([row()]), /regressed/);
  await publisher.publish([row(1001n)]);
  assert.equal(f.committed(), BASE + 1001n);
});

test('missing bootstrap and corrupt pending state fail closed without deleting evidence', async t => {
  const f = await fixture(t);
  await assert.rejects(createFeedPublisher({ ...f.options, query: async () => '' }).initialize(), /bootstrap/);
  const file = path.join(f.directory, '11111111-1111-4111-8111-111111111111.json');
  await writeFile(file, JSON.stringify({ version: 1, rows: [row()], checksum: 'wrong' }));
  await assert.rejects(f.publisher.initialize(), /Invalid durable/);
  assert.equal((await readdir(f.directory)).length, 1);
  assert.deepEqual(f.calls, []);
});

test('result publication positions remain strictly increasing across clock rollback and restart floor', () => {
  const floor = BigInt(Date.now()) * 1000n + 86400_000_000n;
  setResultVersionFloor(floor);
  const candidate = { source: 'rktad', sourceResultId: 'a'.repeat(64),
    sourcePixelId: '10000000-0000-4000-8000-000000000001', pppid: 'fixture-page',
    inputHashType: 'sha256', inputHash: 'b'.repeat(64), observedAt: '2026-11-10 10:00:00.000', customParams: {} };
  const first = resultRow(candidate), second = resultRow(candidate);
  assert.ok(BigInt(first.result_version) > floor);
  assert.ok(BigInt(second.result_version) > BigInt(first.result_version));
  assert.equal(first.emitted_at, publicationTime(first.result_version));
  assert.ok(second.emitted_at > first.emitted_at);
});
