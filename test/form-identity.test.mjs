import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { decideVisit, digest, formProfile, validateObservation, VISIT_MS } from '../src/form-identity.mjs';
import { sourceResultId } from '../src/identity-enrich-core.mjs';

const start = Date.parse('2026-03-01T10:00:00Z');
const key = { source_pixel_id: randomUUID(), pppid: randomUUID() };
const browser = { ...key, page_host: 'shop.example.org', agent_key: digest('agent') };
const loader = { ...browser, active: true, valid: true, human: true, received_ms: start, event_kind: 'loader' };
const post = { ...loader, event_kind: 'identity', received_ms: start + 100, run_key: digest('identity'), browser_key: digest('browser') };
const email = 'visitor@example.org';
const other = 'someone@example.org';
const profile = '1'.repeat(32);
const form = (value = email, submitted = false, change = {}) => ({
  ...browser, observed_ms: start + 1000, request_id: randomUUID(), run_key: digest('ip'), submitted, email: value, ...change,
});
function provider(tag, value, type = 'sha256', status = 'success') {
  const hash = digest(tag + value).slice(0, type === 'sha256' ? 64 : 32);
  const event = { ...post, tag, [type]: hash };
  const result = {
    ...key, source: 'rktad', canonical_sha256: status === 'success' ? digest(value) : null,
    status, source_result_id: sourceResultId({ source: 'rktad', sourcePixelId: key.source_pixel_id,
      pppid: key.pppid, inputHashType: type, inputHash: hash }),
  };
  return { event, result };
}
const li = provider('li', email), td = provider('td', other, 'md5'), fxf = provider('fxf', email, 'md5');
const decide = (forms, providers = []) => decideVisit(forms, [loader, ...providers.map(p => p.event)], providers.map(p => p.result));

for (const submitted of [true, false]) {
  const kind = submitted ? 'submitted' : 'typed only';
  test(kind + ' picks an exact person independent of provider order or duplicate person hashes', () => {
    for (const providers of [[li, td], [td, li], [td, fxf], [fxf, li, td], [li, td, fxf]]) {
      const decision = decide([form(email, submitted)], providers);
      assert.equal(decision.action, 'prefer');
      assert.equal(decision.canonical_sha256, digest(email));
      assert.equal(providers.find(item => item.result.source_result_id === decision.preferred_source_result_id).result.canonical_sha256, digest(email));
    }
    assert.equal(decide([form(email, submitted)], [li, fxf]).reason, 'already_identified');
  });
  test(kind + ' wins against one or multiple conflicting providers without borrowing their data', () => {
    const target = form('third@example.org', submitted);
    for (const providers of [[li], [li, fxf], [td, li], [td, fxf, li]]) {
      const decision = decide([target], providers);
      assert.equal(decision.action, 'identify');
      assert.equal(decision.override, true);
      assert.equal(decision.preferred_source_result_id, null);
      assert.equal(decision.canonical_sha256, digest(target.email));
      const row = formProfile(decision, { email: target.email, profile_pid_all: profile, job_title: 'Unconfirmed' });
      assert.equal(row.payload.email, target.email);
      assert.equal(row.profile_pid_all, null);
      assert.equal(row.payload.job_title, undefined);
      assert.equal(row.payload.form_override, true);
    }
  });
  test(kind + ' is a normal resolved email with no provider or confirmed negatives', () => {
    for (const providers of [[], [provider('fxf', email, 'md5', 'not_found')]]) {
      const decision = decide([form(email, submitted)], providers);
      assert.equal(decision.action, 'identify');
      const record = formProfile(decision);
      assert.equal(record.profile_pid_all, null);
      assert.equal(record.payload.email, email);
      assert.equal(record.payload.sha256_lc_hem, digest(email));
      assert.equal(record.payload.resolved, true);
      assert.equal(record.payload.first_name, undefined);
      assert.deepEqual(record.payload.event_data.static_params, { pid: key.source_pixel_id, intid: key.pppid, custom: {} });
    }
  });
  test(kind + ' repeats coalesce, different emails at the same priority are ambiguous', () => {
    const a = form(email, submitted), b = form(other, submitted);
    assert.equal(decide([a, a, { ...a, request_id: randomUUID() }]).action, 'identify');
    assert.equal(decide([a, b]).reason, 'ambiguous_form');
    assert.equal(decide([b, a], [li, td]).reason, 'ambiguous_form');
  });
}

test('submission wins over typing including earlier or later edits and mismatching submissions', () => {
  const typed = form(other), submitted = form(email, true, { observed_ms: start + 3000 });
  for (const list of [[typed, submitted], [submitted, typed], [typed, form('third@example.org'), submitted],
    [submitted, { ...typed, observed_ms: start + 4000 }]]) {
    assert.equal(decide(list, [li, td]).preferred_source_result_id, li.result.source_result_id);
    assert.equal(decide(list, []).form.email, email);
    assert.equal(decide(list, [td]).override, true);
    assert.equal(decide(list, [td]).form.email, email);
  }
  assert.equal(decide([typed, submitted, form(other, true)], [li, td]).reason, 'ambiguous_form');
});

test('provisional or broken provider evidence must never unlock a new identity', () => {
  assert.equal(decideVisit([form()], [loader, li.event], []).reason, 'pending_provider');
  assert.equal(decide([form()], [provider('td', email, 'md5', 'error')]).reason, 'provider_error');
  assert.equal(decideVisit([form()], [loader], [li.result]).reason, 'conflicting_provider');
  for (const changed of [{ pppid: randomUUID() }, { source_pixel_id: randomUUID() }, { source: 'ip_form' }, { source_result_id: 'a'.repeat(64) }]) {
    assert.equal(decideVisit([form()], [loader, li.event], [{ ...li.result, ...changed }]).reason, 'conflicting_provider');
  }
  assert.equal(decideVisit([form()], [loader, { ...li.event, tag: 'input' }], []).reason, 'invalid_provider');
  assert.equal(decideVisit([form()], [loader, { ...li.event, sha256: 'A'.repeat(64) }], []).reason, 'invalid_provider');
  assert.equal(decideVisit([form()], [loader, { ...post, tag: 'h' }], []).action, 'identify');
  const duplicate = [li, fxf, td].map((p, index) => ({ ...p, result: { ...p.result, profile_pid_all: String(index).repeat(32) } }));
  assert.equal(decide([form()], duplicate).reason, 'conflicting_profiles');
});

test('binding rejects bots, geo-disabled loads, repeated loaders, shared devices and unrelated pages', () => {
  for (const change of [{ active: false }, { valid: false }, { human: false }, { page_host: 'elsewhere.org' },
    { agent_key: digest('different') }, { pppid: randomUUID() }, { source_pixel_id: randomUUID() },
    { received_ms: start - VISIT_MS }, { received_ms: start + 1001 }]) {
    assert.equal(decideVisit([form()], [{ ...loader, ...change }], []).reason, 'unbound');
  }
  assert.equal(decideVisit([form()], [], []).reason, 'unbound');
  assert.equal(decideVisit([form()], [loader, loader], []).reason, 'unbound');
  assert.equal(decide([form(), form(email, false, { run_key: digest('duplicate') })]).reason, 'unbound');
  for (const change of [{ run_key: digest('another') }, { browser_key: digest('another') }, { browser_key: '' },
    { page_host: 'other.example.org' }, { human: false }, { valid: false }, { received_ms: start + VISIT_MS + 1 }]) {
    assert.equal(decideVisit([form()], [loader, li.event, { ...td.event, ...change }], [li.result, td.result]).reason, 'unbound');
  }
  assert.equal(decideVisit([form()], [{ ...loader, browser_key: digest('wrong') }, li.event], [li.result]).reason, 'unbound');
});

test('input schema rejects unexpected personal data, unnormalized values and missing booleans', () => {
  for (const value of ['a@example..org', 'a@example.org/invalid', 'a@example.11', 'bad..name@example.org',
    'a@example..org', '<a>@example.org', 'a.@example.org', 'a]@example.org']) {
    assert.throws(() => validateObservation(form(value)), /Invalid private/);
  }
  assert.equal(validateObservation(form('alex+shop@exämple.org')).email, 'alex+shop@exämple.org');
  for (const change of [{ ip: '192.0.2.1' }, { submitted: 0 }, { submitted: undefined }, { observed_ms: NaN }, { email: 'b@a' },
    { email: 'x@a@b.org' }, { email: ' TEST@example.org' }, { run_key: 'secret' }, { pppid: 'unsafe' }]) {
    assert.throws(() => validateObservation({ ...form(), ...change }), /Invalid private/);
  }
});

test('exact graph enrichment permits only one trusted person, never another profile or an alias', () => {
  const decision = decide([form()]);
  const primary = { email, profile_pid_all: profile, first_name: 'Sample' };
  const flat = { email, profile_pid_all: profile, last_name: 'Person' };
  const enriched = formProfile(decision, primary, flat);
  assert.equal(enriched.profile_pid_all, profile);
  assert.equal(enriched.payload.first_name, 'Sample');
  assert.equal(enriched.payload.last_name, 'Person');
  assert.equal(formProfile(decision, undefined, flat).payload.last_name, 'Person');
  for (const args of [[primary, { ...flat, profile_pid_all: '2'.repeat(32) }], [{ ...primary, email: other }, flat],
    [primary, { ...flat, email: other }], [primary, flat, true], [{ ...primary, profile_pid_all: 'unknown' }]]) {
    const safe = formProfile(decision, ...args);
    assert.equal(safe.payload.email, email);
    assert.equal(safe.profile_pid_all, null);
    assert.equal(safe.payload.first_name, undefined);
    assert.equal(safe.payload.last_name, undefined);
  }
});

test('only an exact graph lookup sharing a verified provider profile enriches an override', () => {
  const match = { ...td, result: { ...td.result, profile_pid_all: profile } };
  const decision = decide([form()], [match, provider('li','different@example.org')]);
  const source = { email, profile_pid_all: profile, job_title: 'Analyst' };
  const record = formProfile(decision, source);
  assert.equal(record.profile_pid_all, profile);
  assert.equal(record.payload.job_title, 'Analyst');
  assert.equal(record.payload.email, email);
  assert.equal(record.payload.form_override, true);
  assert.equal(JSON.stringify(record).includes(other), false);
  for (const invalid of [
    [{ ...source, email: other }], [{ ...source, profile_pid_all: '2'.repeat(32) }],
    [source, { ...source, profile_pid_all: '3'.repeat(32) }], [source, undefined, true],
  ]) {
    const fallback = formProfile(decision, ...invalid);
    assert.equal(fallback.profile_pid_all, null);
    assert.equal(fallback.payload.email, email);
    assert.equal(fallback.payload.job_title, undefined);
  }
  assert.equal(decide([form()], [match, provider('li',email,'sha256','error')]).reason,'provider_error');
  assert.equal(decideVisit([form()], [loader,match.event,li.event], [match.result]).reason,'pending_provider');
});
