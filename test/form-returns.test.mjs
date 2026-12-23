import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp,writeFile,rm,unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { browserScope,digest,verifiedBrowserVisit,VISIT_MS } from '../src/form-identity.mjs';
import { choiceForReturn,ruleForPage,settledReturnEnd,runReturns } from '../src/form-returns.mjs';
import { formSettings } from '../src/form-settings.mjs';
import { assessReturnOperations } from '../scripts/identity_health.mjs';

const start=Date.parse('2026-03-01T10:00:00Z'), pixel=randomUUID(), browser=digest('browser');
const site='shop.example.org';
const scope=browserScope(pixel,site,browser);
const key=()=>({source_pixel_id:pixel,pppid:randomUUID()});
const entries=(page,time=start)=>{
  const base={...page,valid:true,human:true,active:true,page_host:site,agent_key:digest('agent')};
  return [{...base,event_kind:'loader',received_ms:time,browser_key:''},
    {...base,event_kind:'identity',tag:'h',received_ms:time+10,browser_key:browser,
      run_key:digest('post-run'),stable_browser:true}];
};
function record(page,offset=1000,email='alpha@example.org',submitted=true) {
  return {...page,observed_ms:start+offset,email,submitted,request_id:randomUUID(),
    run_key:digest('run'),agent_key:digest('agent'),page_host:site};
}
function item(page,outcome='identify') {
  return {...page,outcome,source_result_id:digest('ip_form\0'+pixel+'\0'+page.pppid),
    checked_at:'2026-03-01 11:00:00.000000'};
}
const timeline=(ms,email='alpha@example.org',seed=true)=>({...key(),email,source_result_id:digest(email+ms),
  scope_key:scope,form_ms:start+ms,seed,ordinary:seed});
const pick=(time,rules,page=key())=>choiceForReturn(page,{loader_ms:start+time,scope},rules)?.email;
test('off stops a remembered person and on requires a new form before remembering again',()=>{
  const off={source_pixel_id:pixel,at_ms:start+2000,use_form_identity:false};
  const settings=formSettings({version:1,changes:[off,{...off,at_ms:start+4000,use_form_identity:true}]});
  const prior={...key(),scope_key:scope,loader_ms:start,form_ms:start+100,seed:true,email:'before@example.org'};
  const fresh={...prior,...key(),loader_ms:start+4000,form_ms:start+4200,email:'new@example.org'};
  const rules=[prior,fresh];
  const match=offset=>choiceForReturn(key(),{loader_ms:start+offset,scope},rules,settings)?.email;
  assert.equal(match(1000),prior.email);
  assert.equal(match(2000),undefined);
  assert.equal(match(4100),undefined);
  assert.equal(match(4500),fresh.email);
});

test('only active, human, consistent, persistent first-party posts can identify a browser',()=>{
  const page=key(), [loader,post]=entries(page);
  assert.equal(verifiedBrowserVisit([loader,post]).scope,scope);
  assert.equal(verifiedBrowserVisit([loader]),null);
  for(const delta of [{human:0},{stable_browser:0},{active:false},{browser_key:''},{agent_key:digest('other')},
    {run_key:''},{received_ms:start+VISIT_MS+1},{page_host:'another.org'},{pppid:randomUUID()},{valid:0}]){
    assert.equal(verifiedBrowserVisit([loader,{...post,...delta}]),null);
  }
  assert.equal(verifiedBrowserVisit([loader,post,{...post,browser_key:digest('different')}]),null);
  assert.equal(verifiedBrowserVisit([loader,post,{...post,run_key:digest('other')}]),null);
  assert.equal(verifiedBrowserVisit([{...loader,active:false},post]),null);
  assert.equal(verifiedBrowserVisit([loader,loader,post]),null);
  assert.equal(browserScope(pixel,'www.'+site,browser),scope);
  assert.notEqual(browserScope(pixel,'different.org',browser),scope);
  assert.notEqual(browserScope(randomUUID(),site,browser),scope);
  assert.notEqual(browserScope(pixel,site,digest('other')),scope);
});

test('one agreeing provider, multiple agreeing candidates and form overrides all establish memory',()=>{
  const k=key(),events=entries(k),form=record(k);
  for(const outcome of ['already_identified','prefer','identify','override']){
    const rule=ruleForPage(item(k,outcome),[form],events);
    assert.ok(rule.seed && rule.ordinary);
    assert.equal(rule.scope_key,scope);
    assert.equal(rule.request_id,form.request_id);
    assert.ok(!JSON.stringify(rule).includes('@'));
  }
  const rejected=ruleForPage(item(k,'mismatch'),[form],events);
  assert.ok(!rejected.seed);
  const known={...item(k,'mismatch'),previous_scope:scope,previous_request:form.request_id,previous_seed:true};
  assert.ok(ruleForPage(known,[form],events).seed);
  assert.ok(!ruleForPage(known,[form,record(k,2000,'other@example.org')],events).scope_key);
  assert.ok(!ruleForPage(known,[form],[events[0]]).scope_key);
});

test('submit outranks typing, unsubmitted complete addresses can seed or switch, ambiguity does not switch',()=>{
  const k=key(), events=entries(k),typed=record(k,1100,'typed@example.org',false), sent=record(k,1200);
  assert.equal(ruleForPage(item(k),[typed,sent],events).request_id,sent.request_id);
  assert.equal(ruleForPage(item(k),[typed],events).request_id,typed.request_id);
  assert.equal(ruleForPage(item(k),[typed,record(k,1400,'other@example.org',false)],events).scope_key,'');
  const first=timeline(1000), next={...timeline(2000,'typed@example.org',false),submitted:false};
  assert.equal(pick(3000,[next,first]),next.email);
});

test('assignments follow form time, never extend backward and persist until a different valid form',()=>{
  const a=timeline(1000),b=timeline(2000,'beta@example.org',false),c=timeline(4000,'gamma@example.org');
  const rows=[c,b,a];
  assert.equal(pick(500,rows),undefined);
  assert.equal(pick(1000,rows),undefined);
  assert.equal(pick(1500,rows),a.email);
  assert.equal(pick(1999,rows,b),b.email);
  assert.equal(pick(3500,rows),b.email);
  assert.equal(pick(8*86400000,rows),c.email);
  assert.equal(pick(8*86400000,[b]),undefined);
  assert.equal(pick(3000,[a,b],a),undefined);
  assert.equal(pick(3000,[{...a,source_pixel_id:randomUUID()}]),undefined);
  assert.equal(pick(3000,[{...a,scope_key:digest('different')}]),undefined);
  assert.equal(pick(3000,[a,{...b,form_ms:a.form_ms}]),undefined);
  assert.equal(pick(5000,[a,{...b,form_ms:a.form_ms},c]),c.email);
});

test('return scans stay behind outstanding form files and stop at new arrivals',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'returns-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const forms={completed_ms:start+4*VISIT_MS,through_ms:start+5*VISIT_MS,settled_through_ms:start+3*VISIT_MS};
  assert.equal(await settledReturnEnd(dir,forms),forms.settled_through_ms+1);
  const name=path.join(dir,(start+4*VISIT_MS)+'.'+(start+2*VISIT_MS)+'.'+digest('pending')+'.pending');
  await writeFile(name,'{}');
  assert.equal(await settledReturnEnd(dir,forms),start+VISIT_MS);
  const incoming=path.join(dir,digest('new')+'.json');
  await writeFile(incoming,'{}');
  assert.equal(await settledReturnEnd(dir,forms),0);
  await unlink(incoming);
  await assert.rejects(settledReturnEnd(dir,{...forms,through_ms:start}));
  await writeFile(path.join(dir,'extra'),'{}');
  await assert.rejects(settledReturnEnd(dir,forms));
});

test('a late correction first marks the recheck as durable without lowering ordinary progress',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'return-state-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const page=key(), form=record(page), state={id:1,start_ms:start,covered_ms:start+100000,revisit_ms:0,version:'1'};
  let persisted;
  const store={query:async()=>JSON.stringify({version:'0'}),progress:async()=>state,
    saveProgress:async row=>{persisted=row;},pendingRules:async()=>[item(page)],
    events:async()=>entries(page),observations:async()=>[form],
    saveRules:async()=>{assert.equal(persisted.revisit_ms,start);throw Error('interrupted rules');}};
  await assert.rejects(runReturns({store,stateDir:dir,startMs:start,endMs:start+120000}),/interrupted rules/);
  assert.equal(persisted.covered_ms,state.covered_ms);
  store.progress=async()=>persisted;
  store.pendingRules=async()=>[];
  store.candidates=async()=>new Map();
  store.prior=async()=>[];
  store.rules=async()=>[];
  const result=await runReturns({store,stateDir:dir,startMs:start,endMs:start+120000});
  assert.equal(result.covered_ms,start+120000);
  assert.equal(result.revisit_ms,0);
  await assert.rejects(runReturns({store,stateDir:dir,startMs:start+1,endMs:start+130000}),/Invalid return progress/);
});

test('return monitoring catches stall, lost commits, input gaps and failed jobs',()=>{
  const cycle={finished_ms:start,backlog:true,covered_ms:start,revisit_ms:0,rules:0,windows:0};
  const clocks={results:'45',feed:'45',committed:'45',commit_rows:'1'};
  const previous={...cycle,finished_ms:start-300000};
  const check=(patch={})=>assessReturnOperations({cycle,clocks,exit_code:0,...patch},previous,start+100);
  assert.deepEqual(check(),['form_returns_stalled']);
  assert.deepEqual(check({cycle:{...cycle,windows:1}}),[]);
  assert.deepEqual(check({cycle:{...cycle,backlog:false},exit_code:1}),['form_returns_failed_or_stale']);
  assert.deepEqual(check({cycle:{...cycle,rules:1},clocks:{...clocks,committed:'44'}}),['form_returns_publication_inconsistent']);
  assert.deepEqual(assessReturnOperations({cycle:{...cycle,waiting_on_forms:true,backlog:false},clocks,exit_code:0},
    {...previous,waiting_on_forms:true},start+100),['form_returns_waiting_on_input']);
});
