import { decideVisit, expectedResults, digest, pageKey, verifiedBrowserVisit } from './form-identity.mjs';
import { normalizeEmail, sourceResultId } from './identity-enrich-core.mjs';

const validPid = v => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v) && !/^0+$/.test(v);
const validEmail = row => {
  const email = normalizeEmail(row?.payload?.email);
  return Boolean(email && digest(email) === row.canonical_sha256);
};
const unique = values => [...new Set(values)];
const byId = (a,b) => a.canonical_sha256.localeCompare(b.canonical_sha256)
  || a.source_result_id.localeCompare(b.source_result_id);
export const primaryId = page => digest(['primary_v1',page.source_pixel_id,page.pppid].join('\0'));

// Map hashes to the original browser leg. Two hashes, retries, or two
// different answers from one leg cannot cast two votes.
export function votesFor(page, events, providers) {
  const ids = new Map(providers.filter(p => p.status === 'success').map(p => [p.source_result_id,p.canonical_sha256]));
  const legs = new Map();
  for (const post of events) {
    if (post.event_kind !== 'identity' || !['li','fxf','td'].includes(post.tag) || pageKey(post)!==pageKey(page)) continue;
    for (const kind of ['md5','sha256']) {
      if (!post[kind]) continue;
      const email = ids.get(sourceResultId({ source:'rktad',sourcePixelId:page.source_pixel_id,
        pppid:page.pppid,inputHashType:kind,inputHash:post[kind] }));
      if (!email) continue;
      if (!legs.has(post.tag)) legs.set(post.tag,new Set());
      legs.get(post.tag).add(email);
    }
  }
  return Object.fromEntries([...legs].filter(([,v])=>v.size===1).map(([k,v])=>[k,[...v][0]]));
}

export function evidence(page, providers, direct, returned, events, forms, settings) {
  const proof = verifiedBrowserVisit(events);
  const successful = providers.filter(p=>p.status==='success').sort(byId);
  const emails = unique(successful.map(p=>p.canonical_sha256)).sort();
  const pids = unique(successful.map(p=>p.profile_pid_all).filter(Boolean));
  const result = {source_pixel_id:page.source_pixel_id,pppid:page.pppid,
    scope:proof?.scope || primaryId(page), time:proof?.loader_ms ?? page.loader_ms,
    votes:proof ? votesFor(page,events,providers) : {}, emails, label:'', reason:'unresolved', winner:null};
  const pick = (reason,winner) => ({...result,reason,winner});
  const hold = reason => pick(reason,null);
  // Recheck the verified loader before using any form evidence, including
  // submitted labels and old actions that may still exist in the source.
  if (settings && !settings.allows(page.source_pixel_id,result.time)) {
    direct = returned = null;
    forms = [];
  }
  // A single exact provider match has no direct feed record. Reuse the
  // original validation to recognize it and to label submitted examples.
  const decision = forms.length ? decideVisit(forms,events,providers) : null;
  const exact = decision?.reason==='already_identified';
  if (decision?.form?.submitted) result.label=decision.canonical_sha256;
  if (exact) {
    const submitted = forms.find(f=>f.submitted);
    if (submitted) result.label=digest(submitted.email);
  }
  if (direct && direct.action!=='clear') {
    if (decision?.action!==direct.action || decision.canonical_sha256!==direct.canonical_sha256
      || Boolean(decision.override)!==(direct.payload.form_override===true)) return hold('stale_form');
    if (direct.action==='prefer') {
      const match=successful.find(p=>p.source_result_id===direct.preferred_source_result_id && p.canonical_sha256===direct.canonical_sha256);
      return match && validEmail(match) ? pick('form',match) : hold('stale_form');
    }
    if (!validEmail(direct) || (direct.profile_pid_all && decision.override && !decision.profiles.has(direct.profile_pid_all))) return hold('stale_form');
    return pick('form',direct);
  }
  if (!exact && returned?.action==='assign') {
    return proof && validEmail(returned) ? pick('return',returned) : hold('stale_return');
  }
  if (proof) {
    const expected=expectedResults(events.filter(e=>e.event_kind==='identity'));
    if (!expected || providers.some(p=>!expected.delete(p.source_result_id)) || expected.size) return hold('incomplete');
  }
  if (providers.some(p=>p.status==='error')) return hold('provider_error');
  if (!emails.length) return hold('not_found');
  if (successful.some(p=>!validEmail(p) || (p.profile_pid_all && !validPid(p.profile_pid_all)))) return hold('unverified');
  if (emails.length===1 && pids.length>1) return hold('conflicting_profiles');
  if (emails.length===1) return pick(exact?'form':'single',successful.find(p=>p.profile_pid_all)||successful[0]);
  if (!proof) return hold('unverified');

  // One independent vote per leg. Rank only this page's verified rows,
  // never enrich one candidate with another candidate's profile.
  const choice=providerChoice(result.votes);
  if (pids.length===1 && successful.every(p=>validPid(p.profile_pid_all))) {
    return pick('alias',successful.find(p=>p.canonical_sha256===choice?.email)||successful[0]);
  }
  if (!choice) return hold('ambiguous_votes');
  const matched=successful.filter(p=>p.canonical_sha256===choice.email);
  if (unique(matched.map(p=>p.profile_pid_all).filter(Boolean)).length>1) return hold('conflicting_profiles');
  return pick(choice.reason,matched.find(p=>p.profile_pid_all)||matched[0]);
}

// Order measured on submitted, multi-address pages. This ranks estimates,
// not confirmed people. A tied or internally split leg never casts two votes.
export function providerChoice(votes) {
  const legs=['li','td','fxf'].filter(tag=>votes[tag]);
  const pair=legs.find(tag=>legs.some(other=>other!==tag && votes[tag]===votes[other]));
  if (pair) return {email:votes[pair],reason:'agreement'};
  const first=legs[0];
  return first ? {email:votes[first],reason:'rank_'+first} : null;
}

// A form can establish browser memory. A provider estimate belongs only to
// its own page and must never suppress a different valid page's evidence.
export function timeline(pages) {
  const ordered=[...pages].sort((a,b)=>a.time-b.time || a.pppid.localeCompare(b.pppid));
  const counts=new Map();
  const out=[];
  let prior=null;
  if (new Set(ordered.map(p=>p.scope)).size>1) throw new Error('Mixed primary scope');
  for (let i=0;i<ordered.length;) {
    let end=i+1;
    while(end<ordered.length && ordered[end].time===ordered[i].time) end++;
    const group=ordered.slice(i,end);
    const authenticated=group.filter(p=>p.winner && ['form','return'].includes(p.reason));
    for (const page of group) {
      // Repetition is measured only. Replayed pages cannot vote twice.
      const votes=Object.entries(page.votes);
      const competing=page.emails.length>1;
      const pair=competing && page.emails.find(k=>votes.filter(([,v])=>v===k).length>=2);
      const agreement=pair?votes.filter(([,v])=>v===pair).map(([leg])=>leg).sort().join('+'):'';
      const ranked=page.emails.map(k=>[k,counts.get(k)||0]).sort((a,b)=>b[1]-a[1]);
      const repeat=competing && ranked[0][1]>=2 && ranked[0][1]>ranked[1][1]?ranked[0][0]:'';
      const previous=page.label && prior && page.time-prior.time<=86400000 ? prior : null;
      out.push({...page,agreement,repeat,consensus:pair||'',previous});
    }
    // No ordering guesses for tabs opened at exactly the same instant.
    const last=out.at(-1);
    if (authenticated.length || group.some(p=>p.label)) prior=null;
    else if (group.some(p=>p.emails.length>1)) {
      prior=group.length===1 ? {time:last.time,agreement:last.agreement,consensus:last.consensus,
        repeat:last.repeat,votes:last.votes} : null;
    }
    for (const page of group) for (const k of page.emails) counts.set(k,(counts.get(k)||0)+1);
    i=end;
  }
  return out;
}
