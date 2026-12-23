import { createHash } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { authoritativeProfilePid, buildPayload, normalizeEmail, normalizeProfilePid, sourceResultId } from './identity-enrich-core.mjs';

export const VISIT_MS = 30 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha = /^[a-f0-9]{64}$/;
const md5 = /^[a-f0-9]{32}$/;
const columns = 'agent_key,email,observed_ms,page_host,pppid,request_id,run_key,source_pixel_id,submitted';
export const validId = value => typeof value === 'string' && uuid.test(value);
const domain = value => (value || '').toLowerCase().replace(/^www\./, '');
const distinct = values => new Set(values).size;
export const pageKey = row => row.source_pixel_id + ':' + row.pppid;
export const digest = value => createHash('sha256').update(value).digest('hex');
export const isPage = row => validId(row?.source_pixel_id) && row.source_pixel_id === row.source_pixel_id.toLowerCase() && validId(row.pppid);

// Independently validate the wire format at the resolver trust boundary.
function validAddress(email) {
  if (email.length > 320 || !/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]{2,}$/.test(email)) return false;
  const [local, domain] = email.split('@');
  if (Buffer.byteLength(local) > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')
    || /[<>(),:;\\[\]"]/.test(local) || /[^\p{L}\p{N}\p{M}.-]/u.test(domain)) return false;
  const ascii = domainToASCII(domain);
  const labels = ascii.split('.');
  return ascii.length <= 253 && labels.length > 1 && /^[a-z][a-z0-9-]+$/.test(labels.at(-1))
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function validateObservation(row) {
  if (!isPage(row) || !validId(row.request_id) || Object.keys(row).sort().join(',') !== columns
    || !Number.isSafeInteger(row.observed_ms) || !/^\d{13}$/.test(String(row.observed_ms))
    || typeof row.run_key !== 'string' || !sha.test(row.run_key)
    || typeof row.agent_key !== 'string' || !sha.test(row.agent_key)
    || typeof row.page_host !== 'string' || !row.page_host || row.page_host.length > 253
    || typeof row.submitted !== 'boolean' || typeof row.email !== 'string'
    || !validAddress(row.email) || normalizeEmail(row.email) !== row.email) {
    throw new Error('Invalid private form observation');
  }
  return row;
}

export function chooseForm(forms) {
  const submitted = forms.filter(row => row.submitted);
  const eligible = submitted.length ? submitted : forms;
  if (distinct(eligible.map(row => row.email)) !== 1) return null;
  return eligible.reduce((first, row) => row.observed_ms < first.observed_ms ? row : first);
}

// Keep the event binding independent of provider identity. The two scripts
// generate different runs. Neither script's run is a cross-page identity key.
function bindVisit(forms, events) {
  const loaders = events.filter(row => row.event_kind === 'loader');
  if (loaders.length !== 1) return null;
  const loader = loaders[0];
  if (!loader.active || !loader.page_host || !loader.human || !loader.valid || !Number.isSafeInteger(loader.received_ms)) return null;
  const bound = (row, time) => pageKey(row) === pageKey(loader)
    && domain(row.page_host) === domain(loader.page_host) && row.agent_key === loader.agent_key
    && time >= loader.received_ms && time <= loader.received_ms + VISIT_MS;
  if (forms.some(row => !bound(row, row.observed_ms)) || (forms.length && distinct(forms.map(row => row.run_key)) !== 1)) return null;
  const posts = events.filter(row => row.event_kind === 'identity');
  if (posts.some(row => !row.human || !row.valid || !bound(row, row.received_ms)
    || !sha.test(row.run_key) || !sha.test(row.browser_key))
    || distinct(posts.map(row => row.run_key)) > 1 || distinct(posts.map(row => row.browser_key)) > 1
    || (loader.browser_key && posts.some(row => row.browser_key !== loader.browser_key))) return null;
  return { loader, posts };
}

export function eligibleObservation(row, events) {
  return Boolean(bindVisit([row], events));
}

// Only the Identity pixel's persistent first-party ID may carry a confirmed
// form across page visits. Never substitute a run, user agent or network IP.
export function browserScope(pixel, host, browserKey) {
  if (!validId(pixel) || !host || !sha.test(browserKey)) return '';
  return digest(['ip_form_return', pixel, domain(host), browserKey].join('\0'));
}

export function verifiedBrowserVisit(events, forms = []) {
  const visit = bindVisit(forms, events);
  if (!visit || !visit.posts.length || visit.posts.some(p => !p.active || !p.stable_browser)) return null;
  const { loader, posts } = visit;
  if (expectedResults(posts) === null) return null;
  const scope = browserScope(loader.source_pixel_id, loader.page_host, posts[0].browser_key);
  if (!scope) return null;
  return { scope, loader_ms: loader.received_ms, post_ms: Math.min(...posts.map(p => p.received_ms)) };
}

export function expectedResults(posts) {
  const ids = new Set();
  for (const post of posts) {
    if (post.tag === 'h' && !post.md5 && !post.sha256) continue;
    if (!['li', 'fxf', 'td'].includes(post.tag) || !(sha.test(post.sha256) || md5.test(post.md5))) return null;
    for (const [type, pattern] of [['sha256', sha], ['md5', md5]]) {
      if (!pattern.test(post[type])) continue;
      ids.add(sourceResultId({
        source: 'rktad', sourcePixelId: post.source_pixel_id, pppid: post.pppid,
        inputHashType: type, inputHash: post[type],
      }));
    }
  }
  return ids;
}

// The provider set must be complete, including hashes that resolved negatively.
// In particular, a transient lookup failure is never a form-only opportunity.
export function decideVisit(forms, events, results) {
  if (!forms.length) return { reason: 'no_form' };
  forms.forEach(validateObservation);
  const visit = bindVisit(forms, events);
  if (!visit) return { reason: 'unbound' };
  const form = chooseForm(forms);
  if (!form) return { reason: 'ambiguous_form' };
  const expected = expectedResults(visit.posts);
  if (!expected) return { reason: 'invalid_provider' };
  const people = new Map();
  for (const row of results) {
    if (row.source !== 'rktad' || pageKey(row) !== pageKey(form) || !expected.delete(row.source_result_id)) {
      return { reason: 'conflicting_provider' };
    }
    if (row.status === 'not_found') continue;
    if (row.status !== 'success' || !sha.test(row.canonical_sha256)
      || (row.profile_pid_all != null && !md5.test(row.profile_pid_all))) return { reason: 'provider_error' };
    if (!people.has(row.canonical_sha256)) people.set(row.canonical_sha256, []);
    people.get(row.canonical_sha256).push(row);
  }
  if (expected.size) return { reason: 'pending_provider' };
  const canonical = digest(form.email);
  const match = people.get(canonical);
  if (people.size && !match) {
    // The form owns this page. Only an independent lookup of its exact
    // address may confirm a provider profile. Never pick an alias by name.
    const profiles = new Set(results.filter(row => row.status === 'success')
      .map(row => row.profile_pid_all).filter(Boolean));
    return {
      action: 'identify', override: true, form, loader_ms: visit.loader.received_ms,
      canonical_sha256: canonical, preferred_source_result_id: null, profiles,
    };
  }
  if (people.size === 1) return { reason: 'already_identified' };
  if (match && distinct(match.map(row => row.profile_pid_all).filter(Boolean)) > 1) return { reason: 'conflicting_profiles' };
  // Align with the bridge's representative row for a canonical email.
  const preferred = match?.slice().sort((a, b) => {
    if (a.emitted_at !== b.emitted_at) return a.emitted_at < b.emitted_at ? -1 : 1;
    return a.source_result_id.localeCompare(b.source_result_id);
  }).at(-1);
  return {
    action: match ? 'prefer' : 'identify', form, loader_ms: visit.loader.received_ms,
    canonical_sha256: canonical,
    preferred_source_result_id: preferred?.source_result_id ?? null,
  };
}

// The input email itself remains usable if there is no unique, verifiable
// graph profile. Never borrow a profile or extra fields from a different email.
export function formProfile(decision, primary, flat, duplicate = false) {
  const { form, canonical_sha256 } = decision;
  const sources = [primary, flat].filter(Boolean);
  const profile = authoritativeProfilePid(primary, flat);
  if (duplicate || !profile || (decision.override && !decision.profiles?.has(profile)) || sources.some(row =>
    normalizeEmail(row.email) !== form.email || normalizeProfilePid(row.profile_pid_all) !== profile)) {
    primary = { email: form.email };
    flat = null;
  }
  const candidate = { sourcePixelId: form.source_pixel_id, pppid: form.pppid };
  const { payload } = buildPayload({ candidate, canonicalSha256: canonical_sha256, primary, flat });
  if (decision.override) payload.form_override = true;
  return { payload, profile_pid_all: authoritativeProfilePid(primary, flat) };
}
