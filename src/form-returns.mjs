import path from 'node:path';
import { formSettings, loadFormSettings } from './form-settings.mjs';
import { readFile,readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { atomicObservation } from './identity-checkpoint.mjs';
import { createReturnPublisher, publicationTime } from './identity-change-feed.mjs';
import { readConfig } from './identity-enrich.mjs';
import { chooseForm,digest,isPage,pageKey,verifiedBrowserVisit,VISIT_MS } from './form-identity.mjs';
import { formStore } from './form-identity-store.mjs';
import { returnStore } from './form-return-store.mjs';

const stamp = value => new Date(value).toISOString().slice(0,23).replace('T',' ');
const group = (rows, key = pageKey) => {
  const values = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!values.has(id)) values.set(id, []);
    values.get(id).push(row);
  }
  return values;
};
const ordinary = new Set(['prefer','identify','already_identified','override']);
const sameRule = (row, old) => row.scope_key === old.previous_scope && row.request_id === old.previous_request
  && row.seed === old.previous_seed && row.ordinary === old.previous_ordinary
  && row.form_ms === Number(old.previous_time) && row.loader_ms === Number(old.previous_loader);

export function ruleForPage(key, forms, events) {
  if (!isPage(key) || !forms.length || key.source_result_id !== digest('ip_form\0' + key.source_pixel_id + '\0' + key.pppid)
    || forms.some(f => pageKey(f)!==pageKey(key))) throw new Error('Invalid form history');
  const row = { source_result_id:key.source_result_id,source_pixel_id:key.source_pixel_id,pppid:key.pppid,
    scope_key:'',request_id:'',loader_ms:0,form_ms:0,submitted:false,seed:false,ordinary:false,checked_at:key.checked_at };
  const form = chooseForm(forms);
  const proof = verifiedBrowserVisit(events, forms);
  if (!form || !proof) return row;
  const direct = ordinary.has(key.outcome);
  const established = key.previous_scope === proof.scope && Boolean(key.previous_seed);
  // An override is a published direct decision and seeds its own timeline.
  // Legacy mismatch rows have no direct publication. Preserve their existing
  // switch behavior until the form resolver re-evaluates the page.
  if (!direct && key.outcome !== 'mismatch' && !(established &&
    ['provider_error','pending_provider'].includes(key.outcome) && key.previous_request===form.request_id)) return row;
  return { ...row, scope_key:proof.scope,request_id:form.request_id,loader_ms:proof.loader_ms,
    form_ms:form.observed_ms,submitted:form.submitted,seed:direct || established,ordinary:direct };
}

// A timeline uses the actual form time, never the order in which historical
// files, graph changes or corrections were published. The current page itself
// can use its own form. An earlier unrelated page cannot see a future form.
export function choiceForReturn(page, proof, rules, settings = formSettings()) {
  if (!proof || !isPage(page)) return null;
  const since = settings.enabledSince(page.source_pixel_id, proof.loader_ms);
  if (since === null) return null;
  let own = null, current = null;
  const times = new Map();
  for (const rule of rules) {
    if (rule.scope_key !== proof.scope || rule.source_pixel_id !== page.source_pixel_id) continue;
    if (rule.form_ms < since || rule.loader_ms < since) continue;
    if (rule.pppid === page.pppid) { own=rule; continue; }
    if (rule.form_ms >= proof.loader_ms) continue;
    if (!times.has(rule.form_ms)) times.set(rule.form_ms,[]);
    times.get(rule.form_ms).push(rule);
  }
  for (const ms of [...times.keys()].sort((a,b)=>a-b)) {
    const ties=times.get(ms);
    if (new Set(ties.map(t=>t.email)).size!==1) { current=null; continue; }
    const candidate=ties.sort((a,b)=>Number(b.seed)-Number(a.seed) || a.source_result_id.localeCompare(b.source_result_id))[0];
    if (candidate.seed || current) current=candidate;
  }
  if (own) {
    if (own.ordinary) return null; // the original form or single exact provider owns this page
    return own.seed || current ? own : null;
  }
  return current;
}

function resultFor(page, proof, choice, prior) {
  if (!choice && prior?.action!=='assign') return null;
  const row = {
    source:'ip_form_return',source_result_id:digest('ip_form_return\0'+page.source_pixel_id+'\0'+page.pppid),
    source_pixel_id:page.source_pixel_id,pppid:page.pppid,action:choice?'assign':'clear',
    submitted:choice?.submitted??false,anchor_source_result_id:choice?.source_result_id??null,
    anchor_observed_at:choice?stamp(choice.form_ms):null,canonical_sha256:choice?digest(choice.email):null,
    observed_at:choice?stamp(proof.post_ms):prior.observed_at,
    loader_observed_at:choice?stamp(proof.loader_ms):prior.loader_observed_at,
    payload:choice?{email:choice.email}:{},
  };
  row.decision_digest=digest(JSON.stringify(row));
  return row.decision_digest===prior?.decision_digest ? null : row;
}

export async function settledReturnEnd(inbox, forms) {
  if (![forms.completed_ms,forms.through_ms,forms.settled_through_ms].every(Number.isSafeInteger)
    || forms.settled_through_ms>Math.min(forms.completed_ms,forms.through_ms)-VISIT_MS) throw new Error('Bad form watermark');
  let end= forms.settled_through_ms+1;
  for (const file of await readdir(inbox)) {
    if (file==='through.json' || file.endsWith('.tmp')) continue;
    const pending=/^\d{13}\.(\d{13})\.[0-9a-f]{64}\.pending$/.exec(file);
    if (pending) end=Math.min(end,Number(pending[1])-VISIT_MS);
    // New arrivals after a form job are not safe to skip.
    else if (/^[0-9a-f]{64}\.json$/.test(file)) return 0;
    else throw new Error('Unknown handoff');
  }
  return end;
}

async function deriveRules(keys,store) {
  const rows=[];
  for (let n=0;n<keys.length;n+=200) {
    const part=keys.slice(n,n+200);
    const forms=group(await store.observations(part)),events=group(await store.events(part));
    for (const key of part) rows.push(ruleForPage(key,forms.get(pageKey(key))||[],events.get(pageKey(key))||[]));
  }
  return rows;
}

// The time window is half open and keyed by the first verified post.
// Larger windows split before work is acknowledged. A prior assignment is
// revisited even if its original form or browser association was withdrawn.
async function scanWindow(store, from, end, settings) {
  const candidates=await store.candidates(from,end);
  if (!candidates) return null;
  const priorRows=await store.prior(from,end);
  if (priorRows.length>1000) return null;
  const histories=group(await store.rules([...candidates.keys()],end),r=>r.scope_key);
  const prior=new Map(priorRows.map(row=>[pageKey(row),row]));
  const keys=new Map(prior);
  for (const scope of histories.keys()) {
    for (const [k,v] of candidates.get(scope) || []) keys.set(k,v);
  }
  if (keys.size>1000) return null;
  const pages=[...keys.values()],changes=[];
  let verified=0,assigned=0,switches=0;
  for (let n=0;n<pages.length;n+=200) {
    const part=pages.slice(n,n+200);
    const events=group(await store.events(part));
    for (const key of part) {
      const k=pageKey(key),proof=verifiedBrowserVisit(events.get(k)||[]);
      if (proof && (proof.post_ms<from || proof.post_ms>=end)) continue;
      const choice=proof && choiceForReturn(key,proof,histories.get(proof.scope)||[],settings);
      if (proof) verified++;
      if (choice) { assigned++; if (choice.pppid===key.pppid) switches++; }
      const result=resultFor(key,proof,choice,prior.get(k));
      if (result) changes.push(result);
    }
  }
  return { changes,verified,assigned,switches,examined:keys.size };
}

export async function runReturns({store,stateDir,startMs,endMs,previewMs=0,now=Date.now,budgetMs=45000,settings=formSettings()}) {
  if (!Number.isSafeInteger(startMs)||startMs<1e12||!Number.isSafeInteger(endMs)||endMs>now()||endMs<0
    ||!Number.isSafeInteger(previewMs)||previewMs<0||previewMs>now()) throw new Error('Invalid return range');
  const deadline=now()+budgetMs;
  const publisher=createReturnPublisher({directory:path.join(stateDir,'form-return-outbox'),query:store.query});
  let version=await publisher.initialize();
  let cursor=await store.progress();
  const stats={rules:0,seeds:0,changed_rules:0,windows:0,verified:0,assigned:0,switches:0,examined:0,published:0,cleared:0};
  async function save(change) {
    const c=BigInt(cursor?.version||0);
    const wall=BigInt(now())*1000n;
    cursor={...cursor,...change,version:String(c>=wall?c+1n:wall)};
    await store.saveProgress(cursor);
  }
  if (!cursor) await save({id:1,start_ms:startMs,covered_ms:startMs,revisit_ms:0});
  if (cursor.start_ms!==startMs || cursor.id!==1 || !Number.isSafeInteger(cursor.covered_ms) || cursor.covered_ms<startMs
    || cursor.covered_ms>now() || !Number.isSafeInteger(cursor.revisit_ms) || (cursor.revisit_ms &&
    (cursor.revisit_ms<startMs || cursor.revisit_ms>=cursor.covered_ms))) throw new Error('Invalid return progress');
  const activeFrom=()=>cursor.revisit_ms||cursor.covered_ms;
  let pending=true;
  // Only a new or changed form can revise a timeline. Persist the earliest
  // affected position before writing the rules so crashes cannot lose a recheck.
  while (pending && now()<deadline && stats.rules<4000) {
    const batch=await store.pendingRules();
    pending=batch.length>1000;
    const keys=batch.slice(0,1000);
    if (!keys.length) break;
    const rules=await deriveRules(keys,store);
    let earliest=activeFrom();
    for (let i=0;i<rules.length;i++) {
      const row=rules[i],old=keys[i];
      if (row.seed) stats.seeds++;
      if (sameRule(row,old)) continue;
      stats.changed_rules++;
      for (const time of [row.loader_ms,Number(old.previous_loader)]) if (time) earliest=Math.min(earliest,Math.max(startMs,time));
    }
    if (earliest<activeFrom()) await save({revisit_ms:earliest});
    await store.saveRules(rules);
    stats.rules+=rules.length;
  }
  // The pending input range is never skipped. Rescans keep the original
  // high watermark and have a separate, restartable low position.
  // Rescan the open interval each cycle. Only the original settled
  // watermark is durable, so late forms can still correct every return.
  const target=Math.max(endMs,previewMs);
  let scan=activeFrom(),step=2*3600000;
  while (!pending && scan<target && now()<deadline && stats.windows<24) {
    const from=scan,end=Math.min(target,from+step);
    const slice=await scanWindow(store,from,end,settings);
    if (!slice) {
      if (step<=1000) throw new Error('Oversized return interval');
      step=Math.max(1000,Math.floor(step/2));
      continue;
    }
    if (slice.changes.length) {
      const clock=BigInt(now())*1000n;
      if (version<clock) version=clock;
      for (const row of slice.changes) {
        row.result_version=String(++version);
        row.emitted_at=publicationTime(version);
        if (row.action==='clear') stats.cleared++;
      }
      await publisher.publish(slice.changes);
      stats.published+=slice.changes.length;
    }
    const stable=Math.min(end,endMs);
    if (stable>activeFrom()) await save({covered_ms:Math.max(cursor.covered_ms,stable),
      revisit_ms:stable<cursor.covered_ms?stable:0});
    scan=end;
    for (const k of ['verified','assigned','examined','switches']) stats[k]+=slice[k];
    stats.windows++;
    if (slice.examined<250) step=Math.min(2*3600000,step*2);
  }
  return {...stats,preview_ms:Math.max(cursor.covered_ms,scan),covered_ms:cursor.covered_ms,revisit_ms:cursor.revisit_ms,target_ms:endMs,
    pending_rules:pending,backlog:pending||Boolean(cursor.revisit_ms)||activeFrom()<endMs,waiting_on_forms:endMs===0};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const started=Date.now();
  let phase='configuration';
  const fail=reason=>console.error(JSON.stringify({event:'identity_form_return_failure',phase,reason,
    at:new Date().toISOString(),elapsed_ms:Date.now()-started}));
  const timer=setTimeout(()=>{fail('timeout');process.exit(1);},85000).unref();
  try {
    const config=readConfig();
    if (!config.changeFeedEnabled) throw new Error('Missing publication stream');
    const forms=JSON.parse(await readFile('/app/state/form-health.json','utf8'));
    if (Date.now()-forms.finished_ms>180000) throw new Error('Stale form cycle');
    const endMs=await settledReturnEnd(process.env.IDENTITY_FORM_INBOX,forms);
    const previewMs=forms.preview_through_ms===undefined ? 0
      : Math.min(forms.preview_through_ms,forms.completed_ms,forms.through_ms,Date.now());
    const db=returnStore(formStore({...config,hostQueryTimeoutMs:25000,sourceQueryTimeoutMs:25000}));
    const store=Object.fromEntries(Object.entries(db).map(([name,fn])=>[name,async(...args)=>{
      phase=name;const result=await fn(...args);phase='resolve';return result;
    }]));
    const stats=await runReturns({settings:await loadFormSettings(),store,stateDir:'/app/state',startMs:Date.parse(process.env.IDENTITY_FORM_RETURN_START),endMs,previewMs});
    const report={event:'identity_form_return_cycle',at:new Date().toISOString(),...stats,
      elapsed_ms:Date.now()-started,finished_ms:Date.now()};
    await atomicObservation('/app/state/form-return-health.json',report);
    console.log(JSON.stringify(report));
  } catch(error) {
    const code=/Code: (\d+)\. DB::Exception/.exec(error.message)?.[1];
    fail(code?'database_'+code:error.name==='TimeoutError'?'query_timeout':'invalid_state_or_dependency');
    process.exitCode=1;
  } finally {clearTimeout(timer);}
}
