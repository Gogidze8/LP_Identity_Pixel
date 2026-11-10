// Completion-aware provider monitoring on the existing five-minute cron.
// Uses start-anchored run cohorts and a grace period, not physical row counts.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { legQuery, query, windowOptions } from './pixel_identification_report.mjs';

const LEGS=['li','fxf','td'];
function numeric(name,fallback,min,max) {
  const value=Number(process.env[name] ?? fallback);
  if(!Number.isFinite(value)||value<min||value>max) throw new Error(`${name} must be between ${min} and ${max}`);
  return value;
}
export function assessLegs(rows, {minimumStarts=100, minimumStartRate=0.2, minimumCompletionRate=0.8, maximumErrorRate=0.5}={}) {
  const totals=Object.fromEntries(['px',...LEGS].map((leg)=>[leg,{started:0,ok:0,empty:0,err:0,unknown:0}]));
  for(const row of rows) if(totals[row.leg]) for(const key of Object.keys(totals[row.leg])) totals[row.leg][key]+=Number(row[key]||0);
  const pxStarts=totals.px.started;
  const legs=LEGS.map((leg)=>{
    const counts=totals[leg], completed=counts.ok+counts.empty+counts.err;
    const startRate=pxStarts ? counts.started/pxStarts : null;
    const completionRate=counts.started ? completed/counts.started : null;
    const errorRate=counts.started ? counts.err/counts.started : null;
    const reasons=[];
    if(pxStarts>=minimumStarts && startRate<minimumStartRate) reasons.push('too few provider starts');
    if(counts.started>=minimumStarts && completionRate<minimumCompletionRate) reasons.push('too many outcomes not received');
    if(counts.started>=minimumStarts && errorRate>maximumErrorRate) reasons.push('too many reported provider errors');
    return {leg,...counts,completed,start_rate:startRate,completion_rate:completionRate,error_rate:errorRate,alerts:reasons};
  });
  return {px_starts:pxStarts,legs,failed:legs.some((leg)=>leg.alerts.length>0),minimum_starts:minimumStarts};
}
export async function main() {
  const window=windowOptions({minutes:numeric('LEG_WINDOW_MIN',30,1,1440),graceSeconds:numeric('LEG_GRACE_SECONDS',120,0,600)});
  const rows=await query(legQuery(window));
  const assessment=assessLegs(rows,{
    minimumStarts:numeric('LEG_MIN_STARTS',100,1,1000000),
    minimumStartRate:numeric('LEG_MIN_RATE',0.2,0,1),
    minimumCompletionRate:numeric('LEG_MIN_COMPLETION_RATE',0.8,0,1),
    maximumErrorRate:numeric('LEG_MAX_ERROR_RATE',0.5,0,1),
  });
  console.log(`leg health ${window.start}..${window.end}, grace ${window.grace_seconds}s, px starts ${assessment.px_starts}, minimum sample ${assessment.minimum_starts}`);
  for(const leg of assessment.legs) {
    const pct=(value)=>value===null ? 'n/a' : `${(value*100).toFixed(1)}%`;
    console.log(`${leg.leg}: start ${leg.started} (${pct(leg.start_rate)} of px) | ok ${leg.ok} | empty ${leg.empty} | err ${leg.err} | unknown ${leg.unknown} | completed ${pct(leg.completion_rate)}`);
    for(const reason of leg.alerts) console.error(`ALERT: leg ${leg.leg}: ${reason}`);
  }
  if(!assessment.px_starts) console.log('No received pixel starts in this window; provider health cannot be assessed.');
  process.exitCode=assessment.failed ? 1 : 0;
  return assessment;
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) main().catch((error)=>{console.error(error.stack||String(error));process.exitCode=2;});
