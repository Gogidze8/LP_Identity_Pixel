import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {formSettings, loadFormSettings, pixelId} from '../src/form-settings.mjs';

const id = randomUUID(), at = 1797936000000;
const off = {source_pixel_id:id, at_ms:at, use_form_identity:false};
const on = {...off,at_ms:at+100,use_form_identity:true};

test('only an explicit off disables a pixel, including delayed visits and boundary times', () => {
  const settings = formSettings({version:1,changes:[off,on]});
  assert.equal(pixelId(id.toUpperCase()),id);
  assert.equal(settings.disabled,0);
  assert.ok(settings.allows(id,at-1));
  assert.ok(settings.allows(randomUUID(),at));
  assert.ok(!settings.allows(id,at));
  assert.ok(!settings.allows(id,at+99));
  assert.ok(settings.allows(id,at+100));
  assert.ok(!settings.allows(id,at-1,at+101));
  assert.ok(!settings.allows(id,at-1,at));
  assert.ok(!settings.allows(id,NaN));
  assert.equal(formSettings({version:1,changes:[off]}).disabled,1);
});

test('a missing or malformed policy fails instead of undoing opt-outs', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'form-policy-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=path.join(root,'policy.json');
  await assert.rejects(loadFormSettings(file));
  for (const changes of [[{...off,use_form_identity:'false'}],[{...off,source_pixel_id:'*'}],
    [off,off],[off,{...on,at_ms:at}],[{...off,at_ms:null}],null]) {
    await writeFile(file,JSON.stringify({version:1,changes}));
    await assert.rejects(loadFormSettings(file));
  }
  await writeFile(file,JSON.stringify({version:1,changes:[off]}));
  assert.equal((await loadFormSettings(file)).allows(id,at),false);
  await writeFile(file,JSON.stringify({version:1,changes:[off,on]}));
  assert.equal((await loadFormSettings(file)).allows(id,at+100),true);
});
