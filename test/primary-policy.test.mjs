import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {sourceResultId} from '../src/identity-enrich-core.mjs';
import {digest} from '../src/form-identity.mjs';
import {evidence,primaryId,timeline,votesFor} from '../src/primary-policy.mjs';
import {assessPrimary} from '../scripts/identity_health.mjs';
import {formSettings} from '../src/form-settings.mjs';

const key={source_pixel_id:randomUUID(),pppid:randomUUID()};
const start=1797936000000;
const makePost=(tag,address,kind='sha256')=>({...key,tag,[kind]:kind==='md5'?digest(address).slice(0,32):digest(address),
  valid:true,active:true,human:true,page_host:'sample.test',agent_key:digest('agent'),event_kind:'identity',received_ms:start+10,
  run_key:digest('run'),stable_browser:true,browser_key:digest('test')});
const loader={...makePost('h',''),event_kind:'loader',received_ms:start};
const row=(post,address,pid=null)=>({...key,source:'rktad',source_result_id:sourceResultId({source:'rktad',
  sourcePixelId:key.source_pixel_id,pppid:key.pppid,inputHashType:post.md5?'md5':'sha256',inputHash:post.md5||post.sha256}),
  canonical_sha256:digest(address),payload:{email:address},profile_pid_all:pid,status:'success'});
const a='a@sample.test',b='b@sample.test',li=makePost('li',a),td=makePost('td',a),fxf=makePost('fxf',b);
const pid='1'.repeat(32);
const x=row(li,a),y=row(fxf,b);
test('explicit off ignores existing direct and remembered decisions and keeps independent provider voting',()=>{
  const settings=formSettings({version:1,changes:[{source_pixel_id:key.source_pixel_id,at_ms:start,use_form_identity:false}]});
  const stale={...y,source:'ip_form',action:'identify'};
  const memory={...y,source:'ip_form_return',action:'assign'};
  const choose=(providers,events)=>evidence({...key,loader_ms:start},providers,stale,memory,[loader,...events],
    [{...key,email:b,submitted:true,observed_ms:start+500}],settings);
  assert.equal(choose([],[]).winner,null);
  assert.equal(choose([x],[li]).reason,'single');
  assert.equal(choose([x,y],[li,fxf]).reason,'rank_li');
  const vote=choose([x,y],[li,td,fxf]);
  assert.equal(vote.reason,'agreement');
  assert.equal(vote.winner.canonical_sha256,digest(a));
  assert.equal(vote.label,'');
});
const input=(providers,events=[loader,li,td,fxf])=>evidence(key,providers,null,null,events,[]);
const unique=input([x],[loader,li]);
const split=input([x,y]);
const visit=(p,t)=>({...p,time:t,pppid:randomUUID()});
test('only independent legs vote, alternative hashes and duplicate events do not',()=>{
  const md=makePost('li',a,'md5'),other=makePost('li',b);
  assert.deepEqual(votesFor(key,[md,li,li,td,fxf],[x,y,row(md,a)]),{li:digest(a),td:digest(a),fxf:digest(b)});
  assert.deepEqual(votesFor(key,[li,other,td,fxf],[x,y]),{td:digest(a),fxf:digest(b)});
  assert.deepEqual(votesFor(key,[{...li,source_pixel_id:randomUUID()}],[x]),{});
});
test('requires complete shared profile evidence and a verified browser for alias merging',()=>{
  const one=row(li,a,pid),two=row(fxf,b,pid);
  assert.equal(input([one,two]).reason,'alias');
  assert.equal(input([one,two]).winner.source_result_id,input([two,one]).winner.source_result_id);
  for(const rows of [[one,y],[x,y],[one,row(fxf,b,'2'.repeat(32))]]) assert.equal(input(rows).reason,'agreement');
  assert.equal(input([one,{...two,payload:{email:a}}]).winner,null);
  assert.equal(input([one,two],[loader,li,{...fxf,browser_key:digest('other')}]).winner,null);
  assert.equal(input([x]).reason,'incomplete');
  assert.equal(input([x,{...y,status:'error'}]).winner,null);
});
test('two independent votes beat LI, then LI beats TD and TD beats FXF',()=>{
  const c='c@sample.test',third=makePost('td',c),z=row(third,c);
  const two=input([x,y],[loader,li,li,fxf,makePost('td',b)]);
  assert.equal(two.reason,'agreement');
  assert.equal(two.winner,y);
  const three=input([y,z,x],[loader,fxf,third,li]);
  assert.equal(three.reason,'rank_li');
  assert.equal(three.winner,x);
  assert.equal(input([y,z],[loader,fxf,third]).winner,z);
  assert.equal(input([x,y],[loader,li,makePost('li',b),fxf]).reason,'rank_fxf');
  assert.equal(input([x,y],[loader,li,makePost('li',b)]).reason,'ambiguous_votes');
});
test('majority wins, repetition is measured and labels arrive strictly later',()=>{
  const label={...unique,label:digest(a),reason:'form'};
  const decisions=timeline([visit(label,4),visit(split,3),visit(unique,2),visit(unique,1)]);
  assert.equal(decisions[2].agreement,'li+td');
  assert.equal(decisions[2].repeat,digest(a));
  assert.equal(decisions[2].winner,x);
  assert.equal(decisions[3].previous.consensus,digest(a));
  assert.equal(decisions[3].previous.repeat,digest(a));
  assert.equal(timeline([visit(split,1),visit(label,1+86400001)])[1].previous,null);
  assert.equal(timeline([visit(unique,1),visit(unique,2),visit(split,2)]).find(r=>r.reason==='agreement').repeat,'');
});
test('provider-only estimates apply per page and never override explicit form and return decisions',()=>{
  const other=input([y],[loader,fxf]);
  const pages=timeline([visit(unique,1),visit(other,2),visit({...other,reason:'form'},3),visit(unique,4),
    visit({...other,reason:'return'},5),visit(other,6)]);
  assert.deepEqual(pages.map(r=>r.winner?.canonical_sha256??null),[a,b,b,a,b,b].map(digest));
  assert.ok(timeline([visit(unique,1),visit(other,1)]).every(r=>r.winner));
  assert.throws(()=>timeline([unique,{...other,scope:digest('other')}]),/Mixed/);
  assert.notEqual(primaryId(key),primaryId({...key,source_pixel_id:randomUUID()}));
});
test('inconsistent form evidence fails closed, clearing a stale form releases a verified return',()=>{
  const returned={action:'assign',payload:{email:b},canonical_sha256:digest(b)};
  const events=[loader,li];
  assert.equal(evidence(key,[x],{...returned,action:'identify'},returned,events,[]).winner,null);
  assert.equal(evidence(key,[x],{action:'clear'},returned,events,[]).reason,'return');
  assert.equal(evidence(key,[x],null,returned,[loader,{...li,active:false}],[]).winner,null);
});
test('monitoring reports publication gaps, stale cycles, and old queued pages separately',()=>{
  const item={exit_code:0,cycle:{finished_ms:start},clocks:{commit_rows:1,results:'1',feed:'1',committed:'1'}};
  assert.deepEqual(assessPrimary(item,start),[]);
  item.clocks.results='2';
  Object.assign(item.cycle,{covered_ms:start,oldest_ready_ms:start-1200001});
  assert.deepEqual(assessPrimary(item,start+1200000),['primary_failed_or_stale','primary_publication_inconsistent','primary_backlog']);
});
