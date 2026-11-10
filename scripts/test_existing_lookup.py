#!/usr/bin/env python3
"""Real existing-result lookup correctness and read-cost regression; isolated."""
import json
from pathlib import Path
import signal
import subprocess
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
IMAGE = ('clickhouse/clickhouse-server:26.1.2.11-alpine@sha256:'
         '64e514bb46b4e43341f4ac615202e4a5e66694bc180930f43d507a55d75d4848')

def main():
    container = None
    def stop(signum, _frame): raise SystemExit(128 + signum)
    for value in (signal.SIGTERM, signal.SIGHUP): signal.signal(value, stop)
    def run(args, **kwargs):
        result = subprocess.run(args, text=True, capture_output=True, timeout=120, **kwargs)
        if result.returncode: raise RuntimeError(result.stderr[-2000:])
        return result.stdout
    def ch(sql):
        return run(['docker','exec','-i',container,'clickhouse-client','--user','fixture',
                    '--password','fixture-only','--multiquery'],input=sql)
    try:
        container = run(['docker','run','-d','--rm','--network','none','--cpus','2','--memory','3g',
            '--label','leadpipe.identity.feed-test=true','--name','identity-existing-'+uuid.uuid4().hex[:8],
            '-e','CLICKHOUSE_USER=fixture','-e','CLICKHOUSE_PASSWORD=fixture-only',
            '-e','CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',IMAGE]).strip()
        for attempt in range(100):
            try: ch('SELECT 1'); break
            except RuntimeError:
                if attempt == 99: raise
                time.sleep(.2)
        ch((ROOT/'deploy/identity-results-v1.sql').read_text())
        ch((ROOT/'deploy/identity-change-feed.sql').read_text())
        ch((ROOT/'deploy/reference-schema.sql').read_text())
        ch("INSERT INTO default.elixir_profile_serving_normalized_hash_build_20260502 "
           "(hem,hem_hash,profile_pid_all,email,is_best_profile_for_hem,updated_at) SELECT "
           "lower(hex(SHA256('fixture@example.invalid'))),cityHash64(lower(hex(SHA256('fixture@example.invalid')))),"
           "repeat('b',32),'fixture@example.invalid',1,toDateTime('2026-11-10')")
        for version, day in [(1,'2026-11-01'),(2,'2026-12-01'),(3,'2027-01-01')]:
            ch("INSERT INTO pixel.identity_results_v1 (source,source_result_id,source_pixel_id,pppid,"
               "input_hash_type,input_hash,status,canonical_sha256,observed_at,updated_at,emitted_at,result_version,payload) "
               "SELECT 'rktad',lower(hex(SHA256(toString(number)))),toUUID('10000000-0000-4000-8000-000000000001'),"
               "concat('fixture-',toString(number)),'sha256',repeat('a',64),'success',repeat('a',64),"
               f"toDateTime64('{day}',3,'UTC'),toDateTime64('{day}',6,'UTC'),toDateTime64('{day}',6,'UTC'),{version},"
               f"concat('{{\"v\":{version},\"blob\":\"',repeat('x',512),'\"}}') FROM numbers(100000) SETTINGS max_threads=2,async_insert=0")
        ch("INSERT INTO pixel.identity_results_v1 SELECT * REPLACE('fixture-other' AS source,4 AS result_version) "
           "FROM pixel.identity_results_v1 FINAL WHERE source_result_id=lower(hex(SHA256('0'))) SETTINGS async_insert=0")
        ch("INSERT INTO pixel.identity_resolution_checks_v1 VALUES ('rktad',lower(hex(SHA256('0'))),"
           "toDateTime64('2027-01-02',6,'UTC'),repeat('c',64),4)")
        code = r'''
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {getExisting,hydrateExistingDecisions,lookupPrimary} from __MODULE__;
const container=__CONTAINER__;
const calls=[];let originalRows;
function query(sql,id='lookup-cache'){
 const result=spawnSync('docker',['exec','-i',container,'clickhouse-client','--user','fixture','--password','fixture-only',
  '--query_id',id,'--multiquery'],{input:sql+' SETTINGS max_threads=2,max_memory_usage=536870912,log_queries=1,output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow',encoding:'utf8',maxBuffer:8*1024*1024});
 if(result.status)throw Error(result.stderr.slice(-1500));return result.stdout.trim()?result.stdout.trim().split('\n').map(JSON.parse):[];
}
const ids=Array.from({length:64},(_,n)=>createHash('sha256').update(String(n)).digest('hex'));
const candidates=[...ids,'f'.repeat(64)].map(sourceResultId=>({sourceResultId}));
const config={resultTable:'pixel.identity_results_v1',changeFeedEnabled:true};
const result=await getExisting(candidates,config,async sql=>{
  calls.push(sql);const rows=query(sql,calls.length===1?'lookup-after':'lookup-cache');
  if(calls.length===1)originalRows=structuredClone(rows);return rows;
 });
assert.equal(result.size,64);assert.equal(result.has('f'.repeat(64)),false);
assert.ok([...result.values()].every(row=>row.payload_json===undefined));
let wideSql;
await hydrateExistingDecisions(candidates,result,config,async sql=>{wideSql=sql;return query(sql,'lookup-hydration');});
for(const row of result.values()){assert.equal(row.source,'rktad');assert.equal(String(row.result_version),'3');assert.equal(JSON.parse(row.payload_json).v,3);}
assert.equal(result.get(ids[0]).reference_revision,'c'.repeat(64));
assert.match(result.get(ids[0]).updated_at,/2027-01-02/);
const before=query(wideSql.replace('PREWHERE source','WHERE source'),'lookup-before');
const sorted=rows=>JSON.stringify([...rows].sort((a,b)=>a.source_result_id.localeCompare(b.source_result_id)));
assert.equal(sorted(before.map(({source_result_id,status,observed_at,updated_at,result_version})=>({source_result_id,status,observed_at,updated_at,result_version}))),sorted(originalRows));
const flush=spawnSync('docker',['exec',container,'clickhouse-client','--user','fixture','--password','fixture-only','--query','SYSTEM FLUSH LOGS'],{encoding:'utf8'});
assert.equal(flush.status,0);
const metrics=query("SELECT query_id,read_rows,read_bytes FROM system.query_log WHERE type='QueryFinish' AND query_id IN ('lookup-before','lookup-after')",'lookup-metrics');
assert.equal(metrics.length,2);const old=metrics.find(x=>x.query_id==='lookup-before'),fresh=metrics.find(x=>x.query_id==='lookup-after');
assert.ok(Number(fresh.read_bytes)<Number(old.read_bytes)/2,JSON.stringify(metrics));
const hem=createHash('sha256').update('fixture@example.invalid').digest('hex');
const exact=query("SELECT toString(cityHash64('"+hem+"')) key",'lookup-exact-key')[0].key;
assert.notEqual(String(Number(exact)),exact);
const rounded=query("SELECT count() n FROM default.elixir_profile_serving_current WHERE hem_hash="+String(Number(exact))+" AND hem='"+hem+"'",'lookup-rounded-key');
assert.equal(Number(rounded[0].n),0);
const profiles=await lookupPrimary([hem],{database_name:'default',table_name:'elixir_profile_serving_current',
 hash_key_column:'hem_hash',hash_column:'hem',source_name:'fixture-primary'}, {},async sql=>query(sql,'lookup-exact-primary'));
assert.equal(profiles.size,1);assert.equal(profiles.get(hem).email,'fixture@example.invalid');
console.log(JSON.stringify({passed:true,physical_rows:300001,logical_selected:64,global_final_latest_versions:true,
 source_scope_preserved:true,cache_revision_preserved:true,complete_hydrated_rows_latest:true,status_rows_equal:true,
 exact_uint64_primary_lookup:true,rounded_key_misses_existing_profile:true,metrics}));
'''.replace('__MODULE__',json.dumps((ROOT/'src/identity-enrich.mjs').as_uri())).replace('__CONTAINER__',json.dumps(container))
        print(run(['node','--input-type=module'],input=code).strip())
        # New feed errors must remain visible alongside legacy reader failures.
        # Intentional failures occur only in this isolated disposable server.
        health=(ROOT/'deploy/consumer-health.sql').read_text().replace('DEFINER = identity_admin','DEFINER = fixture')
        ch("CREATE USER identity_reader IDENTIFIED BY 'fixture-only'; GRANT SELECT ON pixel.* TO identity_reader; ALTER USER identity_reader SETTINGS log_queries=1")
        ch(health)
        for table in ['identity_results_v1','identity_changes_v1','identity_change_commits_v1']:
            failed=subprocess.run(['docker','exec',container,'clickhouse-client','--user','identity_reader','--password','fixture-only',
                '--query','SELECT missing_fixture_column FROM pixel.'+table],capture_output=True,text=True)
            assert failed.returncode != 0
        failed=subprocess.run(['docker','exec',container,'clickhouse-client','--user','identity_reader','--password','fixture-only',
            '--query',"SELECT source_result_id FROM pixel.identity_results_v1 SETTINGS max_rows_to_read=1,read_overflow_mode='throw'"],capture_output=True,text=True)
        assert failed.returncode != 0
        ch('SYSTEM FLUSH LOGS')
        counts=json.loads(ch('SELECT failed,scan_limit_failures FROM pixel.identity_consumer_health_v1 FORMAT JSONEachRow'))
        assert int(counts['failed'])>=4 and int(counts['scan_limit_failures'])>=1,counts
        ch(health)
        after=json.loads(ch('SELECT failed,scan_limit_failures FROM pixel.identity_consumer_health_v1 FORMAT JSONEachRow'))
        assert after==counts
        print(json.dumps({'consumer_health_paths':3,'legacy_and_feed_failures_preserved':True,'scan_limit_code_158_counted':True,'reapply_preserves_history':True}))
    finally:
        if container: subprocess.run(['docker','rm','-f',container],capture_output=True,timeout=30)

if __name__ == '__main__': main()
