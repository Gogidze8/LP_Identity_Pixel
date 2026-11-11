#!/usr/bin/env python3
"""Identity-owned native database, raw JSONL, and operational B2 backups.

Secrets never appear in command arguments or logs. No automatic deletion of
remote backups or original data. Completion markers are uploaded last.
"""
from pathlib import Path
import argparse, datetime, fcntl, gzip, hashlib, json, os, signal, tarfile, threading, urllib.request, uuid
from b2sdk.v3 import B2Api, InMemoryAccountInfo, EncryptionSetting, EncryptionMode, EncryptionAlgorithm

ROOT=Path('/project'); WORK=Path('/backup-state'); NATIVE=Path('/native-backups')
STOP=threading.Event(); LOCK=threading.RLock(); STATE={}
ENCRYPTION=EncryptionSetting(EncryptionMode.SSE_B2,EncryptionAlgorithm.AES256)

def utc():return datetime.datetime.now(datetime.timezone.utc).isoformat()
def atomic(path,value):
    path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    temp=path.with_suffix('.tmp')
    with temp.open('w') as f:json.dump(value,f);f.flush();os.fsync(f.fileno())
    temp.replace(path)
    fd=os.open(path.parent,os.O_DIRECTORY)
    try:os.fsync(fd)
    finally:os.close(fd)

def publish(**values):
    with LOCK:
        STATE.update(values);STATE['heartbeat']=utc();atomic(WORK/'health.json',STATE)

def ch(sql,query_id=None):
    request=urllib.request.Request(os.environ.get('BACKUP_CH_URL','http://clickhouse:8123')+'/?wait_end_of_query=1'+('&query_id='+query_id if query_id else ''),data=sql.encode(),headers={'X-ClickHouse-User':os.environ['BACKUP_CH_USER'],'X-ClickHouse-Key':os.environ['BACKUP_CH_PASSWORD']})
    with urllib.request.urlopen(request,timeout=60) as response:
        return response.read().decode()

def b2():
    api=B2Api(InMemoryAccountInfo());api.authorize_account(application_key_id=os.environ['B2_APPLICATION_KEY_ID'],application_key=os.environ['B2_APPLICATION_KEY'])
    return api.get_bucket_by_name(os.environ['B2_BUCKET'])

def upload(bucket,file,key):
    with file.open('rb') as f:digest=hashlib.file_digest(f,'sha256').hexdigest()
    size=file.stat().st_size
    bucket.upload_local_file(local_file=str(file),file_name=key,file_info={'sha256':digest},encryption=ENCRYPTION)
    remote=bucket.get_file_info_by_name(key)
    if remote.size!=size or remote.file_info.get('sha256')!=digest:raise RuntimeError('Remote size/hash metadata mismatch')
    return {'key':key,'bytes':size,'sha256':digest}

def operational(bucket):
    ident=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    file=WORK/(ident+'-operational.tar.gz')
    with tarfile.open(file,'w:gz',compresslevel=3) as tar:
        for folder in ['src','scripts','deploy','test','docs','state']:
            for p in sorted((ROOT/folder).rglob('*')):
                if p.is_file() and not p.is_symlink() and '__pycache__' not in p.parts and 'backup' not in p.relative_to(ROOT).parts:
                    tar.add(p,arcname=str(p.relative_to(ROOT)),recursive=False)
        for name in ['AGENTS.md','DEPLOYMENT.txt','README.md','Dockerfile','Dockerfile.backup','Dockerfile.backup.dockerignore','compose.yaml','package.json','.dockerignore','.gitignore']:
            p=ROOT/name
            if p.is_file():tar.add(p,arcname=name)
        # Replay offsets must come from before the selected database snapshot.
        # Raw log archives alone do not contain this checkpoint.
        tar.add(ROOT/'logs/ingest-checkpoint.json',arcname='logs/ingest-checkpoint.json',recursive=False)
        for name in ['capture.env','worker.env','credentials.json','standalone-admin.json','standalone-accounts.json','clickhouse-users.xml','admin-client.xml','bootstrap.sql','tunnel.token','b2.env','backup.env']:
            p=ROOT/'secrets'/name
            if p.is_file():tar.add(p,arcname='secrets/'+name)
    result=upload(bucket,file,'identity/operational/'+ident+'/state.tar.gz')
    # Verify a downloaded operational archive, not only provider metadata.
    restored=WORK/(ident+'-download.tar.gz');bucket.download_file_by_name(result['key']).save_to(str(restored))
    with restored.open('rb') as f:
        if hashlib.file_digest(f,'sha256').hexdigest()!=result['sha256']:raise RuntimeError('Operational download checksum mismatch')
    with tarfile.open(restored) as tar:
        for required in ['compose.yaml','secrets/credentials.json','state/progress.json','logs/ingest-checkpoint.json']:
            if required not in tar.getnames():raise RuntimeError('Operational restore member missing')
    result.update(completed_at=utc(),download_verified=True)
    atomic(WORK/'operational-success.json',result);publish(operational=result)
    restored.unlink();file.unlink()
    print(json.dumps({'event':'operational_backup_complete',**result}),flush=True)

def raw_logs(bucket):
    manifest_file=WORK/'raw-manifest.json'
    manifest=json.loads(manifest_file.read_text()) if manifest_file.exists() else {}
    if not manifest_file.exists():atomic(manifest_file,manifest)
    for source in sorted((ROOT/'logs').glob('requests-*.jsonl')):
        if STOP.is_set():return
        info=source.stat();signature=f'{source.name}/{info.st_size}'
        if signature in manifest:continue
        file=WORK/(source.name+'.gz');digest=hashlib.sha256();remaining=info.st_size
        with source.open('rb') as src,gzip.open(file,'wb',compresslevel=3) as dst:
            while remaining:
                chunk=src.read(min(4*1024**2,remaining))
                if not chunk:raise RuntimeError('Raw log shortened during backup')
                dst.write(chunk);digest.update(chunk);remaining-=len(chunk)
        result=upload(bucket,file,'identity/raw/'+source.name+'/'+str(info.st_size)+'.gz')
        result.update(raw_bytes=info.st_size,raw_sha256=digest.hexdigest(),completed_at=utc())
        manifest[signature]=result;atomic(manifest_file,manifest);file.unlink()
    key='identity/raw/manifests/'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'.json'
    result=upload(bucket,manifest_file,key);result['completed_at']=utc();publish(raw=result)

DATABASES='DATABASE pixel_identity, DATABASE pixel, DATABASE NETNEW, DATABASE MERGED, DATABASE Production_Tables, DATABASE crack, TABLE default.elixir_profile_serving_normalized_hash_build_20260502, TABLE default.elixir_profile_serving_current'

def dataset_verified():
    # Database verification precedes both the first full backup and final
    # runtime sign-off. Waiting for standalone-ready here creates a circular
    # dependency and encourages falsely declaring cutover complete.
    try:
        value=json.loads((ROOT/'state/dataset-ready.json').read_text())
        return isinstance(value,dict) and value.get('verified') is True
    except (OSError,ValueError):
        return False

def snapshot_fence():
    # Results/feed/commit tables need one quiet publication interval while the
    # native backup collects their parts. Capture continues; replay uses the
    # older ingest checkpoint already saved in this job.
    outbox=ROOT/'state/change-feed-outbox'
    if outbox.exists() and list(outbox.glob('*.json')):return None
    value=ch("SELECT toString((SELECT max(result_version) FROM pixel.identity_results_v1)) results, "
             "toString((SELECT max(result_version) FROM pixel.identity_changes_v1)) feed, "
             "toString((SELECT max(version) FROM pixel.identity_change_commits_v1)) commits FORMAT JSONEachRow")
    fence=json.loads(value)
    if outbox.exists() and list(outbox.glob('*.json')):return None
    return fence

def retire_native_job(active_file,job,status):
    atomic(WORK/('database-failure-'+job['name']+'.json'),{'job':job,'status':status,'at':utc()})
    active_file.rename(WORK/('database-abandoned-'+job['name']+'-'+job['id']+'.json'))
    directory=os.open(WORK,os.O_DIRECTORY)
    try:os.fsync(directory)
    finally:os.close(directory)

def database(bucket):
    if not dataset_verified():
        publish(database={'status':'waiting_for_verified_migration'});return
    active_file=WORK/'database-active.json'
    if active_file.exists():job=json.loads(active_file.read_text())
    else:
        ident=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        previous=WORK/'database-success.json';base=json.loads(previous.read_text())['name'] if previous.exists() else None
        job={'name':ident,'id':str(uuid.uuid4()),'base':base,'started_at':utc(),'uploaded':{}}
        # Restore must use progress from BEFORE the database snapshot, never a
        # later operational archive's cursor without reconciliation.
        job['progress']=json.loads((ROOT/'state/progress.json').read_text())
        job['ingest_checkpoint']=json.loads((ROOT/'logs/ingest-checkpoint.json').read_text())
        job['snapshot_fence_before']=snapshot_fence()
        if job['snapshot_fence_before'] is None:raise RuntimeError('Publisher busy; postpone native snapshot')
        atomic(active_file,job)
    name=job['name'];destination="File('/var/lib/clickhouse/backups/"+name+"')"
    if not (NATIVE/name/'.backup').exists() or not job.get('snapshot_verified'):
        statuses=ch("SELECT status FROM system.backups WHERE id='"+job['id']+"' FORMAT JSONEachRow").splitlines()
        if not statuses:
            if (NATIVE/name/'.backup').exists():raise RuntimeError('Unverified completed snapshot; inspect before recovery')
            settings="id='"+job['id']+"'"
            if job['base']:settings+=",base_backup=File('/var/lib/clickhouse/backups/"+job['base']+"')"
            ch('BACKUP '+DATABASES+' TO '+destination+' SETTINGS '+settings+' ASYNC FORMAT JSONEachRow',query_id=job['id'])
        while True:
            records=ch("SELECT status,num_files,total_size,uncompressed_size,compressed_size FROM system.backups WHERE id='"+job['id']+"' FORMAT JSONEachRow").splitlines()
            if not records:raise RuntimeError('Native backup status lost; inspect private active state before retry')
            status=json.loads(records[0]);publish(database={'name':name,'phase':'native_snapshot',**status})
            if status['status'] in ['BACKUP_FAILED','BACKUP_CANCELLED'] or (job.get('snapshot_rejected') and status['status']=='BACKUP_CREATED'):
                retire_native_job(active_file,job,status)
                raise RuntimeError('Native backup failed; preserved failed job for a fresh retry')
            if job.get('snapshot_rejected'):raise RuntimeError('Rejected snapshot still draining; no upload permitted')
            if status['status'] not in ['CREATING_BACKUP','BACKUP_CREATED']:
                raise RuntimeError('Native backup status unexpected; preserved active job')
            if not job.get('snapshot_verified') and (status['status']=='BACKUP_CREATED' or status.get('num_files',0)>0):
                before=job.get('snapshot_fence_before');after=snapshot_fence()
                if before is None or after is None or before!=after:
                    job['snapshot_rejected']=True;atomic(active_file,job)
                    if status['status']=='CREATING_BACKUP':
                        ch("KILL QUERY WHERE query_id='"+job['id']+"' AND user=currentUser() ASYNC FORMAT JSONEachRow")
                    else:retire_native_job(active_file,job,status)
                    raise RuntimeError('Publication changed during snapshot collection; no upload permitted')
                job.update(snapshot_verified=True,snapshot_fence_after=after);atomic(active_file,job)
            if status['status']=='BACKUP_CREATED':break
            if STOP.wait(10):return
    if not job.get('snapshot_verified'):raise RuntimeError('Snapshot consistency not verified; no upload permitted')
    files=sorted(p for p in (NATIVE/name).rglob('*') if p.is_file() and p.name!='.backup')
    files.append(NATIVE/name/'.backup')
    for file in files:
        if STOP.is_set():return
        relative=str(file.relative_to(NATIVE/name))
        if relative in job['uploaded']:continue
        result=upload(bucket,file,'identity/database/'+name+'/'+relative)
        job['uploaded'][relative]=result;atomic(active_file,job)
        publish(database={'name':name,'phase':'upload','files_complete':len(job['uploaded']),'files_total':len(files),'bytes_complete':sum(r['bytes'] for r in job['uploaded'].values())})
    manifest=WORK/(name+'-manifest.json')
    atomic(manifest,{**job,'completed_at':utc(),'note':'Restore full base chain before incremental; use the embedded older progress checkpoint.'})
    result=upload(bucket,manifest,'identity/database/'+name+'/manifest.json')
    result.update(name=name,base=job['base'],completed_at=utc(),files=len(files),status='complete')
    atomic(WORK/'database-success.json',result);active_file.unlink();publish(database=result)
    print(json.dumps({'event':'database_backup_complete',**result}),flush=True)

def health():
    try:
        state=json.loads((WORK/'health.json').read_text());now=datetime.datetime.now(datetime.timezone.utc)
        fresh=lambda value,seconds:(now-datetime.datetime.fromisoformat(value)).total_seconds()<seconds
        return fresh(state['heartbeat'],90) and fresh(state['operational']['completed_at'],26*3600) and not state.get('failed')
    except Exception:return False

def run(mode):
    os.umask(0o077);WORK.mkdir(mode=0o700,parents=True,exist_ok=True)
    if mode=='health':raise SystemExit(0 if health() else 1)
    # One writer owns manifests and native backup lineage, including manual runs.
    writer=(WORK/'writer.lock').open('a')
    try:fcntl.flock(writer,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:raise SystemExit('Another backup writer is active')
    try:STATE.update(json.loads((WORK/'health.json').read_text()))
    except (FileNotFoundError,ValueError):pass
    def beat():
        while not STOP.wait(15):publish()
    threading.Thread(target=beat,daemon=True).start()
    for sig in [signal.SIGINT,signal.SIGTERM]:signal.signal(sig,lambda *_:STOP.set())
    while not STOP.is_set():
        try:
            publish(failed=False,error_type=None,started_at=utc());bucket=b2()
            if mode in ['once','daemon','operational']:operational(bucket)
            if mode in ['once','daemon','raw']:raw_logs(bucket)
            if mode in ['once','daemon','database']:database(bucket)
        except Exception as error:
            publish(failed=True,error_type=type(error).__name__)
            print(json.dumps({'event':'backup_failed','error_type':type(error).__name__}),flush=True)
            if mode!='daemon':raise SystemExit(1)
        if mode!='daemon':return
        # Daily cadence, with retry after failures. A large initial database
        # upload remains resumable via database-active.json across restarts.
        if STOP.wait(300 if STATE.get('failed') else 86400):return

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('mode',choices=['daemon','once','operational','raw','database','health']);run(parser.parse_args().mode)
