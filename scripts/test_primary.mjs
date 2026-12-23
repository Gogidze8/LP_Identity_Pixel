// Runs after test_form_identity.mjs in the same isolated fixture.
import {runPrimary} from './src/primary-resolver.mjs';
import {primaryStore} from './src/primary-store.mjs';
const primary=primaryStore(store);
const runBridge=(params={})=>runPrimary({db:primary,start,stateDir,covered:now,now:()=>now+9000000,...params});
const primaryRead=()=>adapter("SELECT source_result_id,pppid,status,profile_pid_all,canonical_sha256,confidence,toJSONString(payload) data FROM fixture_host.identity_primary_results_v1 FINAL WHERE source='rktad'");
const only=make(), aliased=make(), contested=make(), alternate={...make(),browser:only.browser};
await insert('pixel_identity.raw_requests',[
  loader(only),post(only,'td',address),
  loader(aliased),post(aliased,'fxf',address),post(aliased,'td',second),
  loader(contested),post(contested,'li',address),post(contested,'td',address),post(contested,'fxf',second),
  {...loader(alternate),timestamp:stamp(start+5000)},{...post(alternate,'li',second),timestamp:stamp(start+5300)}
]);
const withEmail=(page,email,pid=null)=>({...result(page,email),payload:{email},profile_pid_all:pid});
await change(withEmail(only,address));
await change(withEmail(aliased,address,profile));
await change(withEmail(aliased,second,profile));
await change(withEmail(contested,address));
await change(withEmail(contested,second));
await change({...withEmail(alternate,second),observed_at:stamp(start+5300),loader_observed_at:stamp(start+5000)});
for (const row of await select("SELECT * EXCEPT(updated_at,completed_at,custom_params,static_params,raw_payload,field_sources,source_snapshot) FROM pixel.identity_results_v1 FINAL")) {
  if (![winner,competing,mismatch].some(k=>row.pppid===k.pppid)) continue;
  const email=[address,second,corrected].find(v=>digest(v)===row.canonical_sha256);
  if (email) await change(withEmail({pppid:row.pppid},email,row.profile_pid_all));
}
const deferred=await runBridge({covered:start});
assert.equal(deferred.processed,0);
assert.ok(deferred.waiting>0);
let failOnce=true;
await assert.rejects(runBridge({covered:start,preview:now,db:{...primary,query:async(q,input)=>{
  const response=await primary.query(q,input);
  if (failOnce && q.startsWith('INSERT INTO pixel.identity_primary_changes_v1')) {
    failOnce=false;throw new Error('lost primary acknowledgement');
  }
  return response;
}}}),/lost primary acknowledgement/);
assert.equal((await read('SELECT toString(version) AS version FROM pixel.identity_primary_change_commits_v1 FINAL'))[0].version,'0');
const early=await runBridge({covered:start,preview:now});
assert.ok(early.early>0);
assert.equal(early.early,early.awaiting_review);
assert.equal((await runBridge({covered:start,preview:now})).processed,0);
const bridgeRows=await primaryRead();
assert.equal(new Set(bridgeRows.map(row=>row.pppid)).size,bridgeRows.length);
assert.equal(rowFor(bridgeRows,only).canonical_sha256,digest(address));
assert.equal(rowFor(bridgeRows,alternate).canonical_sha256,digest(second));
assert.equal(rowFor(bridgeRows,aliased).profile_pid_all,profile);
assert.equal(rowFor(bridgeRows,contested).canonical_sha256,digest(address));
assert.equal(rowFor(bridgeRows,contested).confidence,null);
assert.equal(rowFor(bridgeRows,competing).canonical_sha256,digest(address));
assert.ok(bridgeRows.every(r=>!r.data.includes('scope_key') && !r.data.includes('form_override')));
assert.ok(bridgeRows.some(r=>r.status==='success' && !r.profile_pid_all));
const firstFeed=await adapter("SELECT count() AS n FROM fixture_host.identity_primary_changes_v1 FINAL WHERE source='rktad'");
assert.equal(Number(firstFeed[0].n),bridgeRows.length);
assert.ok((await adapter("SELECT * FROM fixture_host.identity_primary_results_by_person_v1 WHERE profile_pid_all='"+profile+"'")).length);
assert.equal((await adapter("SELECT DISTINCT source_result_id FROM fixture_host.identity_primary_results_by_page_v1 WHERE pppid='"+only.pppid+"'")).length,1);
await assert.rejects(read('SELECT * FROM pixel.identity_primary_scores_v1 LIMIT 1'), /ACCESS_DENIED|Not enough privileges/);
console.log('PASS primary recovery, browser conflicts, form priority, verified aliases, committed bridge and private scores');
const revoked=result(only,address,'not_found');
await change(revoked,false);
assert.equal((await runBridge({covered:start,preview:now})).processed,0);
await advance(revoked);
const bridgeRevised=await runBridge({covered:start,preview:now});
assert.equal(bridgeRevised.early,1);
assert.equal(bridgeRevised.awaiting_review,early.early);
assert.equal(bridgeRevised.withdrawals,1);
const newRows=await primaryRead();
assert.equal(rowFor(newRows,only).status,'not_found');
assert.equal(rowFor(newRows,alternate).status,'success');
assert.equal(rowFor(newRows,only).source_result_id,rowFor(bridgeRows,only).source_result_id);
const settledPrimary=await runBridge();
assert.equal(settledPrimary.processed,early.early);
assert.equal(settledPrimary.published,0);
assert.equal(settledPrimary.awaiting_review,0);
const priorState=await primary.progress();
await primary.save({...priorState,version:String(BigInt(priorState.version)+1n),ranked:false});
const [oldScore]=await primary.scores([{source_pixel_id:pixel,pppid:contested.pppid}]);
await primary.score([{...oldScore,version:String(BigInt(oldScore.version)+1n),reason:'conflict'}]);
assert.equal((await runBridge()).reconsidered,1);
assert.equal((await primary.held()).length,0);
console.log('PASS early withdrawal, settlement without duplicate publication and migration of a held page');

// A burst with three independent legs, two competing emails and either
// complete alias evidence or a split profile. Every page is distinct.
const primaryBefore=BigInt((await read('SELECT toString(version) AS cap FROM pixel.identity_primary_change_commits_v1 FINAL'))[0].cap);
const burst=Array.from({length:1000},make);
const requests=[],sourceRows=[];
for (const [i,page] of burst.entries()) {
  requests.push(loader(page),post(page,'li',address),post(page,'fxf',second),post(page,'td',address));
  for (const email of [address,second]) {
    const {updated_at,input_hash,input_hash_type,...row}=withEmail(page,email,i%2?profile:null);
    sourceRows.push(row);
  }
}
await insert('pixel_identity.raw_requests',requests);
await insert('pixel.identity_changes_v1',sourceRows);
await advance(sourceRows.at(-1));
const t0=Date.now();
const stageOne=await runBridge({limit:1111});
assert.ok(stageOne.catching_up);
assert.equal(stageOne.published,0);
const done=await runBridge();
assert.equal(done.published,1000);
assert.equal(done.agreements,1000);
assert.equal(done.alias,500);
assert.equal(done.agreement,500);
const elapsed=Date.now()-t0;
const measurements=[];
const bridgeSQL="SELECT source_result_id,source_pixel_id,pppid,status,profile_pid_all,canonical_sha256,toJSONString(payload) AS payload_json,observed_at,loader_observed_at,confidence,result_version,emitted_at FROM fixture_host.identity_primary_changes_v1 FINAL PREWHERE source='rktad' ORDER BY emitted_at,source_result_id LIMIT 500";
for (let i=0;i<21;i++) {
  const started=Date.now();
  assert.equal((await adapter(bridgeSQL)).length,500);
  if(i) measurements.push(Date.now()-started);
}
measurements.sort((a,b)=>a-b);
const again=await runBridge();
assert.equal(again.published,0);
assert.equal(again.processed,0);
console.log('PASS 2000 changes to 1000 distinct pages, aliases=500 voted=500, work_ms='+elapsed+
  ' read_500_ms_p50='+measurements[9]+' p95='+measurements[18]+' idle_rewrites='+again.published);
const bridgeStart=sourceRows[0].result_version;
const fullSql=(table,limit,from)=>bridgeSQL.replace('fixture_host.identity_primary_changes_v1',table)
  .replace("PREWHERE source='rktad'","PREWHERE source='rktad' AND emitted_at>=fromUnixTimestamp64Micro("+from+",'UTC')")
  .replace('LIMIT 500','LIMIT '+limit);
const rawQuery=fullSql('pixel.identity_changes_v1',2000,bridgeStart);
const preparedQuery=fullSql('pixel.identity_primary_changes_v1',1000,primaryBefore+1n);
const performanceSamples=[[],[]];
for(let r=0;r<13;r++) {
  for(const n of r%2?[1,0]:[0,1]) {
    const startRead=performance.now();
    const rows=await read(n?preparedQuery:rawQuery);
    if(r) performanceSamples[n].push(performance.now()-startRead);
    assert.equal(rows.length,n?1000:2000);
    assert.equal(new Set(rows.map(p=>p.pppid)).size,1000);
  }
}
const p50=performanceSamples.map(times=>Math.round(times.sort((a,b)=>a-b)[5]));
console.log('PASS identical 1000 pages on dedicated reader, old rows=2000 new rows=1000, raw_p50_ms='+p50[0]+' primary_p50_ms='+p50[1]);
import {PRIMARY_CLOCK_SQL} from './scripts/identity_health.mjs';
const [bridgeClock]=await store.select(PRIMARY_CLOCK_SQL);
assert.equal(bridgeClock.results,bridgeClock.feed);
assert.equal(bridgeClock.feed,bridgeClock.committed);

// Disable one pixel after a previously confirmed form. The other fixtures
// above demonstrate the default on path, including exact and remembered leads.
import { loadFormSettings } from './src/form-settings.mjs';
const switchAt=start+1200000;
const configChange={source_pixel_id:pixel,at_ms:switchAt,use_form_identity:false};
await writeFile(stateDir+'/form-identity-settings.json',JSON.stringify({version:1,changes:[configChange]}));
const disabledPolicy=await loadFormSettings();
const providerPage=laterKey(),formAlone=laterKey(),visitAgain=laterKey();
await insert('pixel_identity.raw_requests',[
  ...activeVisit(providerPage,1210000,'pixel',web,second),
  ...activeVisit(formAlone,1220000),...activeVisit(visitAgain,1230000),
]);
await change({...withEmail(providerPage,second),observed_at:stamp(start+1210100),loader_observed_at:stamp(start+1210000)});
await offer([form(providerPage,address,true,1211000),form(formAlone,address,false,1221000)]);
const skipped=await run({...refresh,settings:disabledPolicy,fast:true});
assert.equal(skipped.skipped_by_policy,2);
assert.equal((await store.observations([providerPage,formAlone])).length,0);
assert.equal((await store.prior([providerPage,formAlone])).length,0);
await returnRun({settings:disabledPolicy,endMs:start+1300000});
const postSwitchReturns=await returnRows();
for (const page of [providerPage,formAlone,visitAgain]) assert.equal(rowFor(postSwitchReturns,page),undefined);
assert.ok(rowFor(postSwitchReturns,firstReturn));
await runBridge({settings:disabledPolicy});
const afterSwitch=await primaryRead();
assert.equal(rowFor(afterSwitch,providerPage).canonical_sha256,digest(second));
assert.equal(rowFor(afterSwitch,formAlone),undefined);
assert.equal(rowFor(afterSwitch,visitAgain),undefined);
assert.deepEqual(rowFor(afterSwitch,firstReturn),rowFor(bridgeRows,firstReturn));
assert.equal((await runBridge({settings:disabledPolicy})).published,0);
console.log('PASS explicit off skips typed and submitted forms and memory, retaining historical links and new provider results');
