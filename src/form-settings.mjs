import { readFile } from 'node:fs/promises';
import { validId } from './form-identity.mjs';

export const settingsFile = 'form-identity-settings.json';

export function pixelId(value) {
  const id = typeof value === 'string' ? value.toLowerCase() : '';
  if (!validId(id)) throw new Error('Expected a Pixel UUID');
  return id;
}

// Keep every switch so retries and late evidence use the original visit's
// setting. A new enabled period starts with no previously remembered address.
export function formSettings(data = {version:1, changes:[]}) {
  if (data?.version !== 1 || !Array.isArray(data.changes)) throw new Error('Invalid form identity settings');
  const pixels = new Map();
  for (const change of data.changes) {
    const id = pixelId(change?.source_pixel_id);
    const history = pixels.get(id) || [];
    const previous = history.at(-1);
    if (!Number.isSafeInteger(change.at_ms) || change.at_ms < 1e12 || change.at_ms >= 1e13
      || change.at_ms <= (previous?.at_ms ?? 0)
      || typeof change.use_form_identity !== 'boolean'
      || change.use_form_identity === (previous?.use_form_identity ?? true)) {
      throw new Error('Invalid form identity switch');
    }
    history.push({...change});
    pixels.set(id, history);
  }
  function enabledSince(id, time) {
    const history = pixels.get(id);
    if (!history) return 0;
    if (!Number.isSafeInteger(time)) return null;
    const entry = history.findLast(c => c.at_ms <= time);
    return !entry ? 0 : entry.use_form_identity ? entry.at_ms : null;
  }
  return {
    enabledSince,
    allows(id, time, other = time) {
      const since = enabledSince(id, time);
      return since !== null && (time === other || since === enabledSince(id, other));
    },
    disabled: [...pixels.values()].filter(h => !h.at(-1).use_form_identity).length,
  };
}

// An absent pixel defaults to on. A missing or unreadable production policy
// must stop this job before it can advance through explicitly disabled visits.
export async function loadFormSettings(file = '/app/state/' + settingsFile) {
  return formSettings(JSON.parse(await readFile(file, 'utf8')));
}
