#!/usr/bin/env python3
"""One-time, additive migration helpers. No source data is removed.

Host queries use the deployment host's existing local admin authentication.
The old capture client config is private and mounted only for migration.
Snapshot copies are ordinary independent files, never cross-project hardlinks.
"""
from pathlib import Path
import argparse, datetime, hashlib, json, os, re, subprocess
from functools import lru_cache

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / 'migration'
GRAPH = [
    'MERGED.company', 'crack.cracked_final', 'NETNEW.md5_to_sha256',
    'default.elixir_profile_serving_normalized_hash_build_20260502',
    'Production_Tables.elixir_flat',
]

def query(sql, source='host'):
    if source == 'host':
        command = ['sudo', '-n', 'clickhouse-client', '--multiquery']
    elif source == 'capture':
        command = ['docker', 'exec', '-i', 'ip2company-clickhouse', 'clickhouse-client',
                   '--config-file', '/tmp/identity-migration-client.xml', '--multiquery']
    elif source == 'target':
        command = ['docker', 'compose', 'exec', '-T', 'clickhouse', 'clickhouse-client',
                   '--config-file', '/run/secrets/admin-client.xml', '--multiquery']
    else:
        raise ValueError('Invalid source')
    result = subprocess.run(command, input=sql, text=True, capture_output=True)
    if result.returncode:
        # Server SQL/errors can include data. Keep diagnostics private.
        WORK.mkdir(mode=0o700, exist_ok=True)
        (WORK / 'last-query-error.txt').write_text(result.stderr)
        raise RuntimeError(f'{source} query failed; private migration/last-query-error.txt')
    return result.stdout

def rows(sql, source='host'):
    return [json.loads(line) for line in query(sql + ' FORMAT JSONEachRow', source).splitlines() if line]

def save(file, value):
    temporary = file.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, indent=2) + '\n')
    temporary.replace(file)

def stream_copy(source_table, target_table, predicate, source='capture'):
    """Bounded Native stream: no payloads or credentials in process arguments/logs."""
    if source == 'capture':
        command = ['docker','exec','-i','ip2company-clickhouse','clickhouse-client','--config-file','/tmp/identity-migration-client.xml']
    else:
        command = ['sudo','-n','clickhouse-client']
    sql = f'SELECT * FROM {source_table} FINAL WHERE {predicate} SETTINGS max_threads=2,max_memory_usage=4294967296,max_execution_time=0 FORMAT Native'
    with (WORK / 'stream-errors.log').open('ab') as errors:
        producer = subprocess.Popen(command + ['--query', sql], stdout=subprocess.PIPE, stderr=errors)
        consumer = subprocess.Popen(['docker','compose','exec','-T','clickhouse','clickhouse-client','--config-file','/run/secrets/admin-client.xml',
            '--query',f'INSERT INTO {target_table} SETTINGS async_insert=0 FORMAT Native'], stdin=producer.stdout, stdout=subprocess.DEVNULL, stderr=errors)
        producer.stdout.close()
        result = consumer.wait()
        if result: producer.terminate()
        status = producer.wait()
        if result or status: raise RuntimeError('Native transfer failed; private migration/stream-errors.log')

def fingerprint_hash(table):
    # 24.8 and 26.1 hash a Tuple containing Nullable(UInt16) differently,
    # including when the field is non-null. Encode the only nullable raw field
    # as a null flag plus a non-null value. All other fields remain in the tuple;
    # NULL and port 0 remain distinct. Never certify cross-version raw copies
    # using the legacy tuple(*) checksum.
    if table.split()[0] in ('datasdk.raw_requests', 'pixel_identity.raw_requests', 'pixel_identity.raw_archive'):
        return 'cityHash64(tuple(* EXCEPT(peer_port),isNull(peer_port),ifNull(peer_port,toUInt16(0))))'
    return 'cityHash64(tuple(*))'

def fingerprint_algorithm(table):
    return 'raw-nullable-port-v2' if fingerprint_hash(table) != 'cityHash64(tuple(*))' else 'tuple-v1'

def fingerprint(table, predicate, source='capture'):
    hashed = fingerprint_hash(table)
    return rows(f'SELECT count() n,sum({hashed}) sum,groupBitXor({hashed}) xor FROM {table} WHERE {predicate}' + fingerprint_settings(source, table), source)[0]

@lru_cache(maxsize=16)
def partition_closed_final(table):
    """Enable partition-local deduplication only for the exact owned key layout."""
    name = table.split()[0]
    layouts = {
        'pixel_identity.raw_requests': ('timestamp', 'timestamp,request_id'),
        'pixel_identity.raw_archive': ('timestamp', 'timestamp,request_id'),
        'pixel_identity.organized': ('timestamp', 'session_id,timestamp,request_id,hash_type,hash'),
        'pixel_identity.rktad_sync_hit_events': ('received_at', 'correlation_key,received_at,request_id'),
        'pixel_identity.rktad_sync_hit_events_archive': ('received_at', 'correlation_key,received_at,request_id'),
    }
    if name not in layouts:return False
    database, table_name = name.split('.')
    values = rows(f"SELECT sorting_key,partition_key FROM system.tables WHERE database='{database}' AND name='{table_name}'", 'target')
    if len(values) != 1:return False
    column, expected_key = layouts[name]
    key = re.sub(r'\s+', '', values[0]['sorting_key'])
    partition = re.sub(r'\s+', '', values[0]['partition_key'])
    return key in (expected_key, '('+expected_key+')', 'tuple('+expected_key+')') and partition == f'toYYYYMMDD({column})'

def fingerprint_settings(source, table=''):
    # Wide raw rows across many parts exceeded 4 GiB in FINAL's in-order read
    # pool. Bound its blocks and merge concurrency; keep global FINAL semantics
    # so replacement keys spanning partitions still deduplicate correctly.
    settings = ' SETTINGS max_threads=2,max_memory_usage=4294967296,max_execution_time=0'
    if source == 'target':
        settings += ',max_final_threads=1,max_block_size=4096'
        if partition_closed_final(table):settings += ',do_not_merge_across_partitions_select_final=1'
    return settings

def history_day_fingerprint(table, column, day):
    if not partition_closed_final(table) or column not in ('timestamp','received_at'):
        raise RuntimeError('Daily verification requires a partition-closed timestamp key')
    if datetime.date.fromisoformat(day).isoformat() != day:raise ValueError('Invalid history day')
    start = f"toDateTime64('{day} 00:00:00',3,'UTC')"
    hashed = fingerprint_hash(table)
    value = rows(f'SELECT count() n,sum({hashed}) sum,groupBitXor({hashed}) xor '
        f'FROM {table} FINAL PREWHERE {column}>={start} AND {column}<{start}+INTERVAL 1 DAY'
        + fingerprint_settings('target',table), 'target')[0]
    return {key:str(item) for key,item in value.items()}

def migrate_history():
    WORK.mkdir(mode=0o700, exist_ok=True)
    progress_file=WORK/'history-progress.json'
    progress=json.loads(progress_file.read_text()) if progress_file.exists() else {}
    boundary=json.loads((ROOT/'state/history-boundary.json').read_text())['payloads_from']
    jobs=[
        ('datasdk.rktad_sync_hit_events','pixel_identity.rktad_sync_hit_events_archive','received_at',"1"),
        ('datasdk.payloads','pixel_identity.payloads_archive','received_at',f"tag IN ('h','li','fxf','td') AND received_at < parseDateTime64BestEffort('{boundary}')"),
        ('datasdk.raw_requests','pixel_identity.raw_archive','timestamp',"lower(host) IN ('cdn.rktad.com','fortnum.leadpipe.com')"),
    ]
    for original,target,column,base in jobs:
        dates=rows(f'SELECT DISTINCT toDate({column}) day FROM {original} ORDER BY day SETTINGS max_threads=2,max_execution_time=0','capture')
        groups={}
        for item in dates:
            day=item['day']
            recorded=progress.get(target+'/'+day)
            if recorded is None or recorded.get('fingerprint_algorithm','tuple-v1') != fingerprint_algorithm(target):
                groups.setdefault(day[:7],[]).append(day)
        # Scan unpartitioned payloads once per month, not once for every day.
        # Fingerprints still acknowledge each day independently and retries remain
        # idempotent through the original replacement keys and FINAL validation.
        for month,days in groups.items():
            day_filter=f"toDate({column}) IN ("+','.join("'"+d+"'" for d in days)+')'
            predicate=f"{day_filter} AND ({base})"
            def grouped(table,where,source):
                hashed = fingerprint_hash(table)
                values=rows(f'SELECT toString(toDate({column})) day,count() n,sum({hashed}) sum,groupBitXor({hashed}) xor FROM {table} FINAL WHERE {where} GROUP BY day ORDER BY day' + fingerprint_settings(source, table),source)
                result={v.pop('day'):{k:str(x) for k,x in v.items()} for v in values}
                return {d:result.get(d,{'n':'0','sum':'0','xor':'0'}) for d in days}
            print(json.dumps({'copying_history':original,'month':month,'days':len(days)}),flush=True)
            expected=grouped(original,predicate,'capture')
            if partition_closed_final(target):
                # Restrict the actual read pool to one daily partition. Merely
                # using partition-local FINAL still opens too many wide parts
                # for a month-sized scan. Acknowledge each verified day so a
                # later interruption never repeats the entire successful month.
                for day in days:
                    actual=history_day_fingerprint(target,column,day)
                    if actual!=expected[day]:
                        stream_copy(original,target,f"toDate({column})='{day}' AND ({base})")
                        actual=history_day_fingerprint(target,column,day)
                    if actual!=expected[day]:raise RuntimeError('History fingerprint mismatch: '+target+'/'+day)
                    key=target+'/'+day
                    progress[key]={'source':original,'fingerprint':expected[day],'fingerprint_algorithm':fingerprint_algorithm(target),'verified_at':datetime.datetime.now(datetime.timezone.utc).isoformat()}
                    save(progress_file,progress)
                    print(json.dumps({'verified_history':key,'rows':expected[day]['n']}),flush=True)
                continue
            current=grouped(target,day_filter,'target')
            if current!=expected:stream_copy(original,target,predicate)
            actual=grouped(target,day_filter,'target')
            if actual!=expected:raise RuntimeError('History fingerprint mismatch: '+target+'/'+month)
            for day in days:
                key=target+'/'+day
                progress[key]={'source':original,'fingerprint':expected[day],'fingerprint_algorithm':fingerprint_algorithm(target),'verified_at':datetime.datetime.now(datetime.timezone.utc).isoformat()}
                print(json.dumps({'verified_history':key,'rows':expected[day]['n']}),flush=True)
            save(progress_file,progress)

def snapshot_graph():
    WORK.mkdir(mode=0o700, exist_ok=True)
    manifests = WORK / 'graph'; manifests.mkdir(mode=0o700, exist_ok=True)
    for table in GRAPH:
        database, name = table.split('.')
        manifest = manifests / (table + '.json')
        if manifest.exists():
            info = json.loads(manifest.read_text())
        else:
            info = rows(f"SELECT database,name,uuid,data_paths,total_rows,total_bytes FROM system.tables WHERE database='{database}' AND name='{name}'")[0]
            info['ddl'] = query(f'SHOW CREATE TABLE {table} FORMAT TSVRaw').strip()
            info['parts'] = rows(f"SELECT name,rows,bytes_on_disk,hash_of_all_files,partition_id FROM system.parts WHERE active AND database='{database}' AND table='{name}' ORDER BY name")
            if int(rows(f"SELECT count() n FROM system.mutations WHERE database='{database}' AND table='{name}' AND NOT is_done")[0]['n']) != 0:
                raise RuntimeError('Source has active mutations: ' + table)
            info['snapshot'] = 'identity_standalone_20261110_' + name
            info['at'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
            query(f"ALTER TABLE {table} FREEZE WITH NAME '{info['snapshot']}'")
            save(manifest, info)
        target = WORK / 'parts' / table
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        for part in info['parts']:
            destination = target / part['name']
            done = target / (part['name'] + '.copied')
            if done.exists(): continue
            source = Path('/var/lib/clickhouse/shadow') / info['snapshot'] / Path(info['data_paths'][0]).relative_to('/var/lib/clickhouse') / part['name']
            print(json.dumps({'copying': table, 'part': part['name'], 'bytes': part['bytes_on_disk']}), flush=True)
            # A private .partial directory is never attached. A retry overwrites
            # its files; the completed rename occurs only after cp succeeds.
            partial = target / (part['name'] + '.partial')
            partial.mkdir(exist_ok=True)
            subprocess.run(['sudo', '-n', 'ionice', '-c', '3', 'nice', '-n', '15',
                            'cp', '-a', '--reflink=never', str(source) + '/.', str(partial)], check=True)
            subprocess.run(['sudo', '-n', 'sync', '-f', str(partial)], check=True)
            partial.rename(destination)
            done.write_text('independent copy completed\n')
        print(json.dumps({'copied': table, 'parts': len(info['parts']), 'rows': info['total_rows']}), flush=True)

def attach_graph():
    file=WORK/'graph-attached.json'
    completed=json.loads(file.read_text()) if file.exists() else {}
    for manifest in sorted((WORK/'graph').glob('*.json')):
        info=json.loads(manifest.read_text());table=info['database']+'.'+info['name']
        query('SYSTEM STOP MERGES '+table,'target')
        target=rows(f"SELECT data_paths FROM system.tables WHERE database='{info['database']}' AND name='{info['name']}'",'target')[0]
        path=ROOT/'data/clickhouse'/Path(target['data_paths'][0]).relative_to('/var/lib/clickhouse')/'detached'
        for part in info['parts']:
            key=table+'/'+part['name'];original=WORK/'parts'/table/part['name']
            if key in completed or not original.with_name(part['name']+'.copied').exists():continue
            existing=rows(f"SELECT hash_of_all_files,rows FROM system.parts WHERE active AND database='{info['database']}' AND table='{info['name']}'",'target')
            if not any(str(p['hash_of_all_files'])==str(part['hash_of_all_files']) and str(p['rows'])==str(part['rows']) for p in existing):
                destination=path/part['name']
                if original.exists():
                    subprocess.run(['sudo','-n','chown','-R','1000:1000',str(original)],check=True)
                    original.rename(destination)
                query(f"ALTER TABLE {table} ATTACH PART '{part['name']}'",'target')
            completed[key]={'rows':part['rows'],'source_checksum':part['hash_of_all_files'],'at':datetime.datetime.now(datetime.timezone.utc).isoformat()}
            save(file,completed);print(json.dumps({'attached':key,'rows':part['rows']}),flush=True)

def migrate_results():
    file=WORK/'results-progress.json'
    progress=json.loads(file.read_text()) if file.exists() else {'cutoff':query('SELECT now64(6) FORMAT TSVRaw').strip(),'partitions':{}}
    save(file,progress)
    table='pixel.identity_results_v1'
    partitions=rows(f'SELECT DISTINCT toYYYYMM(observed_at) month FROM {table} ORDER BY month')
    for item in partitions:
        month=str(item['month'])
        if month in progress['partitions']:continue
        predicate=f"toYYYYMM(observed_at)={month} AND updated_at < parseDateTime64BestEffort('{progress['cutoff']}')"
        print(json.dumps({'copying_results':month}),flush=True)
        expected=fingerprint(table+' FINAL',predicate,'host')
        stream_copy(table,table,predicate,'host')
        actual=fingerprint(table+' FINAL',predicate,'target')
        if {k:str(v) for k,v in expected.items()}!={k:str(v) for k,v in actual.items()}:raise RuntimeError('Result partition fingerprint mismatch')
        progress['partitions'][month]=expected;save(file,progress)
        print(json.dumps({'verified_results':month,'rows':expected['n']}),flush=True)

def migrate_capture():
    """Copy the quiesced collector while replacement HTTP capture spools to disk.

    The replacement must have CH_WRITE=0 until this finishes. Both original
    writers must be stopped so payload/status versions are stable for comparison.
    Resolver and ingest checkpoints remain unchanged throughout the transfer.
    """
    for name in ['identity-pixel-capture', 'identity-pixel-worker']:
        state=subprocess.run(['docker','inspect','--format','{{.State.Running}}',name],text=True,capture_output=True,check=True).stdout.strip()
        if state!='false':raise RuntimeError('Stop original capture and worker before final capture migration')
    file=WORK/'capture-progress.json'
    progress=json.loads(file.read_text()) if file.exists() else {}
    view='pixel_identity.rktad_sync_hit_events_from_raw'
    query('DETACH TABLE '+view,'target')
    try:
        for name in ['raw_requests','organized','payloads','ingest_status','rktad_sync_hit_events']:
            table='pixel_identity.'+name
            expected=fingerprint(table+' FINAL','1','capture')
            current=fingerprint(table+' FINAL','1','target')
            if {k:str(v) for k,v in expected.items()}!={k:str(v) for k,v in current.items()}:
                print(json.dumps({'copying_capture':table}),flush=True)
                stream_copy(table,table,'1','capture')
            actual=fingerprint(table+' FINAL','1','target')
            if {k:str(v) for k,v in expected.items()}!={k:str(v) for k,v in actual.items()}:
                raise RuntimeError('Capture fingerprint mismatch: '+table)
            progress[name]={'fingerprint':expected,'verified_at':datetime.datetime.now(datetime.timezone.utc).isoformat()}
            save(file,progress)
            print(json.dumps({'verified_capture':table,'rows':expected['n']}),flush=True)
    finally:
        query('ATTACH TABLE '+view,'target')

if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['snapshot-graph','history','attach-graph','results','capture'])
    args = parser.parse_args()
    if args.action=='snapshot-graph':snapshot_graph()
    elif args.action=='history':migrate_history()
    elif args.action=='attach-graph':attach_graph()
    elif args.action=='results':migrate_results()
    elif args.action=='capture':migrate_capture()
