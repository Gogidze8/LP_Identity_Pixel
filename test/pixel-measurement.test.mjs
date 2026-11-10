import test from 'node:test';
import assert from 'node:assert/strict';
import { interval95, compareMetric, compareReports, windowOptions } from '../scripts/pixel_identification_report.mjs';
import { assessLegs } from '../scripts/leg_health.mjs';

function metric(identified,visitors) {return {identified,visitors,rate:identified/visitors,interval_95:interval95(identified,visitors)};}
function health(overrides={}) {
  return [{leg:'px',started:1000},...['li','fxf','td'].map((leg)=>({leg,started:1000,ok:250,empty:650,err:50,unknown:50,...(overrides[leg]||{})}))];
}
test('identification comparison separates a material measured drop from routine variation',()=>{
  assert.equal(compareMetric(metric(2900,10000),metric(3000,10000)).alert,false);
  assert.equal(compareMetric(metric(2600,10000),metric(3000,10000)).alert,true);
  const regression=compareMetric(metric(2000,10000),metric(3000,10000));
  assert.equal(regression.alert,true);
  assert.equal(regression.status,'possible_drop');
  assert.ok(Math.abs(regression.change_percentage_points+10)<1e-10);
  assert.equal(compareMetric(metric(3500,10000),metric(3000,10000)).alert,false);
});
test('tiny samples and zero baseline yield do not trigger identification regression alarms',()=>{
  assert.equal(compareMetric(metric(0,5),metric(3000,10000)).status,'insufficient_data');
  assert.equal(compareMetric(metric(0,1000),metric(0,1000)).alert,false);
  assert.equal(compareMetric({visitors:0},metric(30,100)).status,'insufficient_data');
  assert.equal(interval95(0,0),null);
  assert.ok(interval95(0,1000)[0]>=0);
  assert.ok(interval95(1000,1000)[1]<=1);
});
test('a large new-release drop remains visible even if aggregate traffic is mostly legacy',()=>{
  const baseline={window:{minutes:60},agreed:metric(3000,10000),identity_nonempty:metric(3000,10000),cohorts:[]};
  const current={window:{minutes:60},agreed:metric(2900,10000),identity_nonempty:metric(2900,10000),cohorts:[{dimension:'release',release:'1.0.7',...metric(100,1000)}]};
  const comparison=compareReports(current,baseline);
  assert.equal(comparison.agreed.alert,false);
  assert.equal(comparison.releases[0].alert,true);
});
test('measurement windows are mature, fixed and bounded to one day',()=>{
  const now=Date.parse('2026-09-17T06:10:30Z');
  assert.deepEqual(windowOptions({now}),{start:'2026-09-17T05:08:00.000Z',end:'2026-09-17T06:08:00.000Z',grace_seconds:120,minutes:60});
  assert.throws(()=>windowOptions({now,end:'2026-09-17T06:10:00Z'}),/grace/);
  assert.throws(()=>windowOptions({now,minutes:1441}),/1440/);
  assert.throws(()=>windowOptions({now,start:'invalid'}),/valid UTC/);
  assert.throws(()=>windowOptions({now,excludeInstall:["x' OR 1=1"]}),/UUID/);
  assert.deepEqual(windowOptions({now,excludeInstall:['12345678-1234-1234-1234-123456789abc']}).excluded_installations,['12345678-1234-1234-1234-123456789abc']);
});
test('leg monitoring catches missing terminal events even when every leg started',()=>{
  const result=assessLegs(health({fxf:{ok:0,empty:0,err:0,unknown:1000}}));
  assert.equal(result.failed,true);
  assert.deepEqual(result.legs.find((leg)=>leg.leg==='fxf').alerts,['too many outcomes not received']);
});
test('leg monitoring distinguishes legitimate empty results, high errors, low starts and low samples',()=>{
  assert.equal(assessLegs(health({li:{ok:0,empty:1000,err:0,unknown:0}})).failed,false);
  assert.equal(assessLegs(health({li:{ok:0,empty:300,err:700,unknown:0}})).failed,true);
  assert.equal(assessLegs(health({td:{started:10,ok:0,empty:0,err:10,unknown:0}})).failed,true);
  assert.equal(assessLegs([{leg:'px',started:10},{leg:'li',started:10,err:10}]).failed,false);
});

test('a near-total loss of received visitors is visible even when rate cannot be estimated',()=>{
  const baseline={window:{minutes:60},agreed:metric(300,1000),identity_nonempty:metric(300,1000),cohorts:[]};
  const current={window:{minutes:60},agreed:{visitors:0},identity_nonempty:{visitors:0},cohorts:[]};
  const comparison=compareReports(current,baseline);
  assert.equal(comparison.agreed.status,'insufficient_data');
  assert.equal(comparison.received_visitor_volume.alert,true);
  assert.equal(comparison.received_visitor_volume.status,'possible_traffic_or_capture_loss');
});

test('a measured material decline is labelled inconclusive rather than a pass when intervals overlap',()=>{
  const result=compareMetric(metric(145,500),metric(165,500));
  assert.equal(result.alert,false);
  assert.equal(result.intervals_separated,false);
  assert.equal(result.status,'observed_drop_inconclusive');
  assert.ok(result.relative_change < -0.1);
  assert.equal(compareMetric(metric(135,500),metric(150,500)).status,'observed_drop_inconclusive');
});
