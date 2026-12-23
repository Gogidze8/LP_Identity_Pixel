import { readFile } from 'node:fs/promises';
import { atomicState } from '../src/identity-checkpoint.mjs';
import { formSettings, pixelId, settingsFile } from '../src/form-settings.mjs';

// Run via scripts/form-identity-setting, which holds the host writer lock.
const file = 'state/' + settingsFile;
const args = process.argv.slice(2);
async function main() {
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' || args.length !== 1 || args[0] !== 'init') throw error;
    data = {version:1, changes:[]};
    await atomicState(file, data);
  }
  const settings = formSettings(data);
  if (args.length === 1 && ['init','list'].includes(args[0])) {
    const ids = new Set(data.changes.map(c => pixelId(c.source_pixel_id)));
    return {default_use_form_identity:true, disabled:[...ids].filter(id => !settings.allows(id, Date.now()))};
  }
  const [value, action] = args;
  if (args.length !== 2 || !['on','off','status'].includes(action)) throw new Error();
  const id = pixelId(value);
  const at = Date.now();
  const current = settings.allows(id, at);
  const enabled = action === 'status' ? current : action === 'on';
  if (enabled !== current) {
    data.changes.push({source_pixel_id:id, at_ms:at, use_form_identity:enabled});
    formSettings(data);
    await atomicState(file, data);
  }
  return {source_pixel_id:id, use_form_identity:enabled, changed:enabled !== current};
}

try {
  console.log(JSON.stringify(await main()));
} catch {
  console.error('Unable to read or update form settings. Check the settings file and use scripts/form-identity-setting list or <pixel-uuid> status|on|off.');
  process.exitCode = 1;
}
