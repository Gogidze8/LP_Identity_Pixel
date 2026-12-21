import test from 'node:test';
import assert from 'node:assert/strict';
import { assessIdentityOperations, assessProviderChanges, assessFormOperations, sustainedFlags } from '../scripts/identity_health.mjs';
import { legQuery, windowOptions } from '../scripts/pixel_identification_report.mjs';
const now = Date.parse('2026-10-24T06:00:00Z');

test('form monitoring separates confirmed delays from work progressing during backfill', () => {
  const cycle = { through_ms: now, completed_ms: now, finished_ms: now, backlog: true, oldest_ready_ms: 10, acknowledged: 1 };
  const clocks = { results: '10', feed: '10', committed: '10', commit_rows: '1' };
  const windows = [{ hours: 168, latest_page: '2026-10-23 23:00:00.000' }];
  const assess = (change = {}, prior) => assessFormOperations({ cycle, clocks, windows, exit_code: 0, ...change }, prior, now);
  assert.deepEqual(assess({}, { ...cycle, oldest_ready_ms: 1, finished_ms: now - 1000 }), []);
  assert.deepEqual(assess({}, { ...cycle, finished_ms: now - 500 }), ['form_queue_stalled']);
  assert.deepEqual(assess({ cycle: { ...cycle, backlog: false } }), ['form_no_recent_eligible_pages']);
  assert.deepEqual(assess({ clocks: { ...clocks, committed: '9' } }), ['form_publication_inconsistent']);
  const delayed = assess({ cycle: { through_ms: 0, completed_ms: 0, provider_lag_ms: 86400000 }, exit_code: 1 });
  assert.deepEqual(delayed, ['form_worker_failed_or_stale','form_export_delayed','form_replay_delayed','form_provider_changes_delayed','form_no_recent_eligible_pages']);
  assert.deepEqual(sustainedFlags({}, delayed).confirmed, []);
  assert.deepEqual(sustainedFlags(sustainedFlags({}, delayed).counts, delayed).confirmed, delayed);
});
const healthy = () => ({ checkpoint: { completed_until: '2026-10-24T05:58:00Z' }, worker: { at: '2026-10-24T05:59:00Z', status: 'ok' }, sample: { sampled: 128, unresolved: 0, error_results: 0 }, reads: { failed: 0 } });

test('healthy idle periods do not report an identity incident', () => assert.deepEqual(assessIdentityOperations(healthy(), now), []));
test('late, stopped and missing progress cannot be hidden by a running history job', () => {
  const state = healthy();state.checkpoint.completed_until = '2026-10-24T03:15:00Z';state.worker.status = 'running';
  assert.ok(assessIdentityOperations(state, now).includes('identity_resolution_delayed'));
  state.worker.at = '2026-10-24T03:17:00Z';assert.ok(assessIdentityOperations(state, now).includes('identity_worker_stale'));
  state.checkpoint = null;assert.ok(assessIdentityOperations(state, now).includes('identity_checkpoint_missing'));
});
test('captured observations without a saved row and reader scan failures are separate flags', () => {
  const state = healthy();state.sample.unresolved = 3;state.reads.failed = 1;
  assert.deepEqual(assessIdentityOperations(state, now), ['identity_unresolved_observations', 'identity_consumer_read_failures']);
  state.sample = { sampled: 0, unresolved: 0 };state.reads.failed = 0;
  assert.deepEqual(assessIdentityOperations(state, now), []);
});
test('failed probes and persisted semantic errors are visible', () => {
  const state = healthy();state.errors = ['identity_observation_check_failed'];state.worker.status = 'failed';state.sample.error_results = 1;
  assert.ok(assessIdentityOperations(state, now).includes('identity_worker_failed'));
  assert.ok(assessIdentityOperations(state, now).includes('identity_error_results'));
  assert.ok(assessIdentityOperations(state, now).includes('identity_observation_check_failed'));
});
test('two consecutive observations confirm; recovery resets the debounce', () => {
  const first = sustainedFlags({}, ['failure']);assert.deepEqual(first.confirmed, []);
  const second = sustainedFlags(first.counts, ['failure']);assert.deepEqual(second.confirmed, ['failure']);
  const recovered = sustainedFlags(second.counts, []);assert.deepEqual(recovered.counts, {});
  assert.deepEqual(sustainedFlags(recovered.counts, ['failure']).confirmed, []);
});
test('site/provider degradation below the old 50 percent threshold is detected', () => {
  const baseline = [{ install_id: 'site', leg: 'li', started: 1000, ok: 400, err: 50 }];
  const current = [{ install_id: 'site', leg: 'li', started: 1000, ok: 150, err: 250 }];
  const flags = assessProviderChanges(current, baseline);
  assert.ok(flags.some(flag => flag.key === 'provider_error_increase/site/li'));
  assert.ok(flags.some(flag => flag.key === 'provider_yield_drop/site/li'));
  assert.ok(flags.some(flag => flag.installation === 'all'));
});
test('low samples, routine fluctuations, missing baseline and empty non-provider legs do not trigger', () => {
  const base = [{ install_id: 'site', leg: 'li', started: 1000, ok: 400, err: 50 }];
  assert.deepEqual(assessProviderChanges([{ ...base[0], ok: 370, err: 70 }], base), []);
  assert.deepEqual(assessProviderChanges([{ ...base[0], started: 10, ok: 0, err: 10 }], base), []);
  assert.deepEqual(assessProviderChanges(base, []), []);
  assert.deepEqual(assessProviderChanges([{ leg: 'px', started: 1000, err: 1000 }], base), []);
});
test('existing leg query stays aggregate; optional per-site query groups installation explicitly', () => {
  const window = windowOptions({ now });
  assert.match(legQuery(window), /^SELECT release, leg,/);
  assert.match(legQuery(window, { byInstallation: true }), /^SELECT release, install_id, leg,/);
  assert.match(legQuery(window, { byInstallation: true }), /GROUP BY release, install_id, leg/);
});

test('a day of publications far above the weekly median raises a surge flag', async () => {
  const { publicationSurge, assessIdentityOperations: assess } = await import('../scripts/identity_health.mjs');
  // December 2026: about 110k/day normal, 5.5M/day while unchanged results were republished.
  assert.equal(publicationSurge({ last_24h: '5526104', baseline_median: 120637 }), true);
  assert.equal(publicationSurge({ last_24h: 141861, baseline_median: 114164 }), false);
  assert.equal(publicationSurge({ last_24h: 361000, baseline_median: 120637 }), false);
  assert.equal(publicationSurge({ last_24h: 20000, baseline_median: 100 }), false);
  assert.equal(publicationSurge({ last_24h: 900000, baseline_median: 0 }), false);
  assert.equal(publicationSurge(undefined), false);
  assert.ok(assess({ publications: { last_24h: 6013935, baseline_median: 120470 } }).includes('identity_publication_surge'));
});
