import path from 'node:path';
import { formSettings, loadFormSettings } from './form-settings.mjs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { atomicObservation } from './identity-checkpoint.mjs';
import { createPrimaryPublisher, publicationTime, resultDecision } from './identity-change-feed.mjs';
import { readConfig } from './identity-enrich.mjs';
import { isPage, pageKey } from './form-identity.mjs';
import { formStore } from './form-identity-store.mjs';
import { primaryStore, feeds } from './primary-store.mjs';
import { primaryId,evidence,timeline } from './primary-policy.mjs';

const group=(rows,key=pageKey)=>{
  const groups=new Map();
  for (const row of rows) {
    const k=key(row);
    if (!groups.has(k)) groups.set(k,[]);
    groups.get(k).push(row);
  }
  return groups;
};
const chunks=async(rows,fn,size=1000)=>{
  const result=[];
  for (let n=0;n<rows.length;n+=size) result.push(...await fn(rows.slice(n,n+size)));
  return result;
};
const key=({source_pixel_id,pppid})=>({source_pixel_id,pppid});
const ms=time=>Date.parse(time.replace(' ','T')+'Z');
const stamp=time=>new Date(time).toISOString().slice(0,23).replace('T',' ');
const later=(a,b)=>BigInt(a.us)>BigInt(b.us) || (a.us===b.us && a.id>b.id);
const timeOk=v=>Number.isSafeInteger(v) && v>=1e12 && v<1e13;
const tick=(version,now)=>String(BigInt(now())*1000n>BigInt(version)?BigInt(now())*1000n:BigInt(version)+1n);

function output(page) {
  const w=page.winner;
  const payload={...w?.payload};
  delete payload.form_override;
  return {source:'rktad',source_result_id:primaryId(page),...key(page),status:w?'success':'not_found',
    canonical_sha256:w?.canonical_sha256??null,profile_pid_all:w?.profile_pid_all??null,
    observed_at:w?.observed_at??stamp(page.time),loader_observed_at:w?.loader_observed_at??stamp(page.time),
    confidence:page.reason==='agreement'||page.reason.startsWith('rank_') ? null : w?.confidence??null,payload};
}

function summary(page) {
  const w=page.winner;
  if (!w) return page;
  // Do not repeatedly hydrate historical profiles when a browser revisits.
  return {...page,winner:{source:w.source,source_result_id:w.source_result_id,canonical_sha256:w.canonical_sha256,
    profile_pid_all:w.profile_pid_all??null,decision:resultDecision(output(page))}};
}

async function prepare(db,pages,caps,version,settings) {
  const candidates=group(await db.providers(pages));
  const allowed=p=>settings.allows(p.source_pixel_id,p.loader_ms);
  const formPages=pages.filter(allowed);
  const actions=group(formPages.length ? await db.decisions(formPages,caps) : []);
  const relevant=pages.filter(p=>actions.has(pageKey(p)) || candidates.get(pageKey(p))?.some(r=>r.status==='success'));
  const events=group(await chunks(relevant,db.events,500));
  const forms=group(await db.observations(relevant.filter(allowed)));
  const previous=group(await db.scopes(pages));
  const bindings=[],updates=[],fresh=new Map(),scopes=new Set();
  for (const page of pages) {
    const id=pageKey(page);
    const rows=actions.get(id)||[];
    const item=evidence(page,candidates.get(id)||[],rows.find(r=>r.source==='ip_form'),
      rows.find(r=>r.source==='ip_form_return'),events.get(id)||[],forms.get(id)||[],settings);
    fresh.set(id,item);
    const old=previous.get(id)||[];
    if (!old.some(r=>r.scope_key===item.scope)) bindings.push({...key(page),scope_key:item.scope});
    for (const scope_key of new Set([item.scope,...old.map(r=>r.scope_key)])) {
      scopes.add(scope_key);
      updates.push({...key(page),scope_key,version,body:scope_key===item.scope?JSON.stringify(summary(item)):''});
    }
  }
  await db.bind(bindings);
  await db.record(updates);
  const histories=await chunks([...scopes],db.history);
  const groups=group(histories.map(row=>JSON.parse(row.body)),row=>row.scope);
  const decisions=[...groups.values()].flatMap(timeline);
  const keys=new Set(decisions.map(pageKey));
  if (keys.size!==decisions.length || pages.some(p=>!keys.has(pageKey(p)))) throw new Error('Incomplete primary history');
  return {fresh,decisions};
}

async function reconcile(db,{fresh,decisions},caps,version,publish,stats) {
  const scores=new Map((await chunks(decisions,db.scores)).map(s=>[pageKey(s),s]));
  const changed=[],updates=[];
  for (const page of decisions) {
    const old=scores.get(pageKey(page));
    const decision=page.winner?.decision || resultDecision(output(page));
    const score={...key(page),loader_ms:String(page.time),reason:page.reason,candidates:page.emails.length,
      agreement:page.agreement,submitted_key:page.label,consensus:page.consensus,repeated:page.repeat,
      prior_pair:page.previous?.agreement||'',prior_consensus:page.previous?.consensus||'',prior_repeated:page.previous?.repeat||'',
      prior_li:page.previous?.votes.li||'',prior_fxf:page.previous?.votes.fxf||'',prior_td:page.previous?.votes.td||'',
      li:page.votes.li||'',fxf:page.votes.fxf||'',td:page.votes.td||'',decision};
    if (!old || Object.entries(score).some(([k,v])=>String(v)!==String(old[k]))) updates.push({...score,version});
    if (old?.decision!==decision) changed.push(page);
    if (!fresh.has(pageKey(page))) continue;
    stats[page.reason]=(stats[page.reason]||0)+1;
    if (page.consensus) stats.agreements++;
    if (page.repeat) stats.repeats++;
  }
  const rehydrate=changed.filter(p=>p.winner && !fresh.has(pageKey(p)));
  const prior=group([...await chunks(rehydrate,db.providers),...await chunks(rehydrate,p=>db.decisions(p,caps))]);
  const current=new Map((await chunks(changed.map(primaryId),db.current)).map(r=>[r.source_result_id,r]));
  const changes=[];
  for (const page of changed) {
    const id=pageKey(page);
    const winner=page.winner && (fresh.get(id)?.winner || prior.get(id)?.find(r=>r.source_result_id===page.winner.source_result_id));
    const row=output({...page,winner});
    if (page.winner && (!winner || resultDecision(row)!==page.winner.decision)) throw new Error('Inconsistent primary hydration');
    const before=current.get(row.source_result_id);
    if (before && resultDecision(before)===resultDecision(row)) continue;
    changes.push(row);
  }
  for (let i=0;i<changes.length;i+=1000) await publish(changes.slice(i,i+1000));
  for (let i=0;i<updates.length;i+=2000) await db.score(updates.slice(i,i+2000));
  stats.published+=changes.length;
  stats.withdrawals+=changes.filter(r=>r.status!=='success' && current.get(r.source_result_id)?.status==='success').length;
}

export async function runPrimary({db,stateDir,start,covered,preview=covered,now=Date.now,limit=4000,batch=1000,settings=formSettings()}) {
  if (!timeOk(start) || !timeOk(covered) || !timeOk(preview) || preview<covered || preview>now() || start>now()
    || !Number.isInteger(limit) || limit<1 || limit>10000 || !Number.isInteger(batch) || batch<1 || batch>1500) throw new Error('Invalid primary window');
  const publisher=createPrimaryPublisher({query:db.query,directory:path.join(stateDir,'primary-outbox')});
  let clock=await publisher.initialize();
  const saved=await db.progress();
  if (!saved && clock!==0n) throw new Error('Lost primary cursor');
  const state=saved||{start,ranked:true,cursors:{},pending:[],version:'0'};
  if (state.start!==start || state.pending.some(p=>!isPage(p)||!timeOk(p.loader_ms)||!timeOk(p.due))) throw new Error('Invalid primary progress');
  const save=async busy=>{
    state.version=tick(state.version,now);
    await db.save({...state,busy});
  };
  const stats={inputs:0,processed:0,agreements:0,repeats:0,published:0,withdrawals:0,form_disabled_pixels:settings.disabled};
  const caps=await db.caps();
  const pending=new Map(state.pending.map(p=>[pageKey(p),p]));
  const floor={us:String(BigInt(start)*1000n),id:''};
  let catchingUp=false;
  const eligible=p=>p.due<covered || (!p.early && p.due<preview);
  const counts=ready=>{
    const review=[...pending.values()].filter(p=>p.early && p.due>=covered).length;
    return {covered_ms:covered,preview_ms:preview,ready,awaiting_review:review,waiting:pending.size-ready-review};
  };
  if (saved && state.ranked && !saved.busy && !state.pending.some(eligible)
    && feeds.every(([s])=>state.cursors[s] ? !later(state.cursors[s],caps[s]) && !later(caps[s],state.cursors[s]) : later(floor,caps[s]))) {
    return {...stats,...counts(0),catching_up:false,oldest_ready_ms:null};
  }
  await save(true);
  if (!state.ranked) {
    const held=await db.held();
    for (const row of held) {
      const loader_ms=Number(row.loader_ms);
      if (!isPage(row)||!timeOk(loader_ms)) throw new Error('Invalid held page');
      if (!pending.has(pageKey(row))) pending.set(pageKey(row),{...key(row),loader_ms,due:loader_ms});
    }
    state.ranked=held.length<200;
    stats.reconsidered=held.length;
  }
  for (const feed of feeds) {
    const [source]=feed;
    const cursor=state.cursors[source]||floor;
    if (later(cursor,caps[source])) {
      if (state.cursors[source]) throw new Error('Regressed input clock');
      continue;
    }
    if (!later(caps[source],cursor)) continue;
    const rows=await db.changes(feed,cursor,caps[source],start,limit);
    const valid=rows.filter(isPage);
    if (source==='rktad') await db.cache(valid);
    stats.inputs+=valid.length;
    for (const row of valid) {
      const old=pending.get(pageKey(row));
      const loader_ms=ms(row.loader_observed_at||row.observed_at);
      const due=source==='ip_form'?loader_ms:ms(row.observed_at);
      if (!timeOk(loader_ms)||!timeOk(due)) throw new Error('Invalid page time');
      pending.set(pageKey(row),{...key(row),loader_ms,due:Math.max(due,old?.due||0)});
    }
    const last=rows.at(-1);
    state.cursors[source]=rows.length===limit?{us:last.us,id:last.source_result_id}:caps[source];
    if (later(caps[source],state.cursors[source])) catchingUp=true;
  }
  // Persist the work list and the three cursors together. No page is
  // removed until publication, current rows and private scores are durable.
  state.pending=[...pending.values()];
  if (state.pending.length>100000) throw new Error('Primary queue capacity');
  const ready=state.pending.filter(eligible).sort((a,b)=>Number(!!a.early)-Number(!!b.early)||a.loader_ms-b.loader_ms);
  const pages=catchingUp?[]:ready.slice(0,batch);
  if (pages.length) {
    await save(true);
    const prepared=await prepare(db,pages,caps,state.version,settings);
    await reconcile(db,prepared,caps,state.version,async rows=>{
      clock=BigInt(tick(clock,now));
      for (const row of rows) {
        row.result_version=String(++clock);
        row.emitted_at=publicationTime(clock);
      }
      await publisher.publish(rows);
    },stats);
    // A provisional page stays queued for final review. Any upstream
    // revision replaces its pending entry and triggers a new early pass.
    stats.early=0;
    for (const p of pages) {
      if (p.due<covered) pending.delete(pageKey(p));
      else {
        pending.set(pageKey(p),{...p,early:true});
        stats.early++;
      }
    }
    state.pending=[...pending.values()];
    stats.processed=pages.length;
  }
  await save(false);
  return {...stats,...counts(ready.length-pages.length),
    catching_up:catchingUp,oldest_ready_ms:ready[pages.length]?.loader_ms??null};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const started=Date.now();
  let phase='configuration';
  const fail=reason=>console.error(JSON.stringify({event:'identity_primary_failure',reason,phase,elapsed_ms:Date.now()-started}));
  const timer=setTimeout(()=>{fail('timeout');process.exit(1);},65000).unref();
  try {
    const config=readConfig();
    const returns=JSON.parse(await readFile('/app/state/form-return-health.json','utf8'));
    if (!config.changeFeedEnabled || Date.now()-returns.finished_ms>180000 || returns.pending_rules || returns.revisit_ms) {
      throw new Error('Waiting for current return evidence');
    }
    const store=primaryStore(formStore({...config,hostQueryTimeoutMs:20000,sourceQueryTimeoutMs:20000}));
    const db=Object.fromEntries(Object.entries(store).map(([name,fn])=>[name,async(...args)=>{
      phase=name;const result=await fn(...args);phase='derive';return result;
    }]));
    const stats=await runPrimary({settings:await loadFormSettings(),db,stateDir:'/app/state',start:Date.parse(process.env.IDENTITY_PRIMARY_START),covered:returns.covered_ms,
      preview:returns.preview_ms??returns.covered_ms});
    const report={event:'identity_primary_cycle',...stats,elapsed_ms:Date.now()-started,finished_ms:Date.now()};
    await atomicObservation('/app/state/primary-health.json',report);
    console.log(JSON.stringify(report));
  } catch (error) {
    const code=/Code: (\d+)\. DB::Exception/.exec(error.message)?.[1];
    fail(code?'database_'+code:error.name==='TimeoutError'?'query_timeout':'invalid_state_or_dependency');
    process.exitCode=1;
  } finally {clearTimeout(timer);}
}
