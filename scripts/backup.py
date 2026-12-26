#!/usr/bin/env python3
"""Identity-owned native database, raw JSONL, and operational B2 backups.

Secrets never appear in command arguments or logs. Remote backups and completed
backups are never deleted here. Guarded local cleanup requires remote verification.
Completion markers are uploaded last.
"""
from pathlib import Path
import argparse, datetime, fcntl, gzip, hashlib, json, os, random, re, shutil, signal, tarfile, threading, time, urllib.request, uuid
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED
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

def atomic_observation(path,value):
    """Private atomic monitoring snapshot, never durable recovery/completion state."""
    path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    temp=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp')
    fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    try:
        with os.fdopen(fd,'w') as f:json.dump(value,f)
        temp.replace(path)
    finally:temp.unlink(missing_ok=True)

def publish(**values):
    with LOCK:
        STATE.update(values);STATE['heartbeat']=utc();atomic_observation(WORK/'health.json',STATE)

def ch(sql,query_id=None):
    request=urllib.request.Request(os.environ.get('BACKUP_CH_URL','http://clickhouse:8123')+'/?wait_end_of_query=1'+('&query_id='+query_id if query_id else ''),data=sql.encode(),headers={'X-ClickHouse-User':os.environ['BACKUP_CH_USER'],'X-ClickHouse-Key':os.environ['BACKUP_CH_PASSWORD']})
    with urllib.request.urlopen(request,timeout=60) as response:
        return response.read().decode()

def b2():
    api=B2Api(InMemoryAccountInfo(),max_upload_workers=upload_workers());api.authorize_account(application_key_id=os.environ['B2_APPLICATION_KEY_ID'],application_key=os.environ['B2_APPLICATION_KEY'])
    return api.get_bucket_by_name(os.environ['B2_BUCKET'])

def upload_workers():return max(1,min(64,int(os.environ.get('BACKUP_UPLOAD_WORKERS','8'))))

def progress_checkpoint_limits():
    batch=int(os.environ.get('BACKUP_PROGRESS_BATCH_FILES','256'))
    interval=float(os.environ.get('BACKUP_PROGRESS_INTERVAL_SECONDS','30'))
    if not 1<=batch<=4096:raise ValueError('BACKUP_PROGRESS_BATCH_FILES must be between 1 and 4096')
    if not 1<=interval<=300:raise ValueError('BACKUP_PROGRESS_INTERVAL_SECONDS must be between 1 and 300')
    return batch,interval

def upload(bucket,file,key):
    with file.open('rb') as f:digest=hashlib.file_digest(f,'sha256').hexdigest()
    size=file.stat().st_size
    # The pinned SDK validates B2 upload checksums (including multipart parts).
    # Its returned FileVersion is the server acknowledgement, so a second HEAD
    # for every tiny data file adds latency without another content check.
    remote=bucket.upload_local_file(local_file=str(file),file_name=key,file_info={'sha256':digest},encryption=ENCRYPTION)
    if remote.file_name!=key or remote.size!=size or remote.file_info.get('sha256')!=digest:
        raise RuntimeError('Remote size/hash metadata mismatch')
    if file.name=='.backup' or key.endswith('/manifest.json'):
        remote=bucket.get_file_info_by_name(key)
        if remote.size!=size or remote.file_info.get('sha256')!=digest:raise RuntimeError('Remote publication verification mismatch')
    return {'key':key,'bytes':size,'sha256':digest}

def upload_native_files(bucket,files,job,active_file):
    """Bound both in-flight files and SDK multipart workers; only main thread commits.

    A crash may repeat a checkpoint batch plus bounded in-flight completions.
    Re-uploading immutable objects is safe; no completion manifest exists until
    every file is acknowledged and the final upload map is durably committed.
    """
    batch_files,interval_seconds=progress_checkpoint_limits()
    remaining=iter(f for f in files if str(f.relative_to(NATIVE/job['name'])) not in job['uploaded'])
    started=time.monotonic();initial_bytes=sum(v['bytes'] for v in job['uploaded'].values())
    completed_bytes=initial_bytes;dirty=0;last_commit=started
    def commit():
        nonlocal dirty,last_commit
        atomic(active_file,job);dirty=0
        publish(database={'name':job['name'],'phase':'upload','files_complete':len(job['uploaded']),
            'files_total':len(files)+1,'bytes_complete':completed_bytes,'upload_workers':upload_workers(),
            'session_bytes_per_second':round((completed_bytes-initial_bytes)/max(1,time.monotonic()-started))})
        last_commit=time.monotonic()
    failure=None
    with ThreadPoolExecutor(max_workers=upload_workers()) as pool:
        pending={}
        def fill():
            while not STOP.is_set() and failure is None and len(pending)<upload_workers():
                file=next(remaining,None)
                if file is None:break
                relative=str(file.relative_to(NATIVE/job['name']))
                pending[pool.submit(upload,bucket,file,'identity/database/'+job['name']+'/'+relative)]=relative
        fill()
        try:
            while pending:
                done,_=wait(pending,timeout=1,return_when=FIRST_COMPLETED)
                for future in done:
                    relative=pending.pop(future)
                    try:
                        result=future.result();job['uploaded'][relative]=result
                        completed_bytes+=result['bytes'];dirty+=1
                    except Exception as error:failure=error
                # Keep at most upload_workers futures queued, but let network
                # work overlap the main thread's durable progress commit.
                fill()
                if dirty and (dirty>=batch_files or time.monotonic()-last_commit>=interval_seconds):commit()
        finally:
            if dirty:commit()
    if failure is not None:raise failure
    return not STOP.is_set()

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

# Owner decision 2026-12-25: the static people/reference tables are NOT backed up
# (Production_Tables.elixir_flat, NETNEW.md5_to_sha256 and
# default.elixir_profile_serving_normalized_hash_build_20260502). See docs/BACKUP_SCOPE.md.
DATABASES='DATABASE pixel_identity, DATABASE pixel, DATABASE MERGED, DATABASE crack, TABLE default.elixir_profile_serving_current'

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
    outboxes=[ROOT/'state/change-feed-outbox',ROOT/'state/form-change-outbox',ROOT/'state/form-return-outbox',ROOT/'state/primary-outbox']
    if any(next(directory.glob('*.json'),None) for directory in outboxes):return None
    fields=("toString((SELECT max(result_version) FROM pixel.identity_results_v1)) results, "
            "toString((SELECT max(result_version) FROM pixel.identity_changes_v1)) feed, "
            "toString((SELECT max(version) FROM pixel.identity_change_commits_v1)) commits")
    if (ROOT/'state/form-provider-cursor.json').exists():
        fields+=(", toString((SELECT max(result_version) FROM pixel.identity_form_results_v1)) form_results, "
                 "toString((SELECT max(result_version) FROM pixel.identity_form_changes_v1)) form_feed, "
                 "toString((SELECT max(version) FROM pixel.identity_form_change_commits_v1)) form_commits")
    if os.environ.get('IDENTITY_FORM_RETURNS_ENABLED')=='1':
        fields+=(", toString((SELECT max(result_version) FROM pixel.identity_form_return_results_v1)) return_results, "
                 "toString((SELECT max(result_version) FROM pixel.identity_form_return_changes_v1)) return_feed, "
                 "toString((SELECT max(version) FROM pixel.identity_form_return_change_commits_v1)) return_commits, "
                 "toString((SELECT max(version) FROM pixel.identity_form_return_progress_v1)) return_progress, "
                 "toString((SELECT max(checked_at) FROM pixel.identity_form_browser_rules_v1)) return_rules")
    if os.environ.get('IDENTITY_PRIMARY_ENABLED')=='1':
        fields+=(", toString((SELECT max(result_version) FROM pixel.identity_primary_results_v1)) primary_results, "
                 "toString((SELECT max(result_version) FROM pixel.identity_primary_changes_v1)) primary_feed, "
                 "toString((SELECT max(version) FROM pixel.identity_primary_change_commits_v1)) primary_commits, "
                 "toString((SELECT max(version) FROM pixel.identity_primary_progress_v1)) primary_progress, "
                 "(SELECT max(JSONExtractBool(state,'busy')) FROM pixel.identity_primary_progress_v1 FINAL) primary_busy")
    value=ch("SELECT "+fields+" FORMAT JSONEachRow")
    fence=json.loads(value)
    if any(next(directory.glob('*.json'),None) for directory in outboxes):return None
    if 'form_commits' in fence and not fence['form_results']==fence['form_feed']==fence['form_commits']:return None
    if os.environ.get('IDENTITY_FORM_RETURNS_ENABLED')=='1' and (
        not all(k in fence for k in ('return_results','return_feed','return_commits','return_progress','return_rules'))
        or not fence['return_results']==fence['return_feed']==fence['return_commits']):return None
    if os.environ.get('IDENTITY_PRIMARY_ENABLED')=='1' and (
        not all(k in fence for k in ('primary_results','primary_feed','primary_commits','primary_progress','primary_busy'))
        or fence['primary_busy'] or not fence['primary_results']==fence['primary_feed']==fence['primary_commits']):return None
    return fence

def retire_native_job(active_file,job,status):
    atomic(WORK/('database-failure-'+job['name']+'.json'),{'job':job,'status':status,'at':utc()})
    active_file.rename(WORK/('database-abandoned-'+job['name']+'-'+job['id']+'.json'))
    directory=os.open(WORK,os.O_DIRECTORY)
    try:os.fsync(directory)
    finally:os.close(directory)

def native_base(name):
    """Native base recorded by ClickHouse itself, or None for a full snapshot."""
    base=ET.parse(NATIVE/name/'.backup').getroot().findtext('base_backup','')
    if not base:return None
    match=re.fullmatch(r"File\('/var/lib/clickhouse/backups/(\d{8}T\d{6}Z)'\)",base)
    if not match:raise RuntimeError('Unknown native base reference; cleanup refused')
    return match.group(1)

def choose_base(now=None):
    """Every incremental depends directly on one recent full, never on another incremental.

    Returns None (take a new full) without a usable full of the same table scope.
    """
    days=float(os.environ.get('BACKUP_FULL_INTERVAL_DAYS','7'))
    try:
        previous=json.loads((WORK/'database-success.json').read_text())
        full=previous.get('base') or previous['name']
        manifest=json.loads((WORK/(full+'-manifest.json')).read_text())
        age=(now or time.time())-datetime.datetime.fromisoformat(manifest['started_at']).timestamp()
        if manifest.get('base') or manifest.get('scope')!=DATABASES or age>=days*86400-3600:return None
        if native_base(full) is not None:return None
        return full
    except (OSError,ValueError,KeyError,ET.ParseError):return None

def remote_complete(bucket,name):
    """Every local file, the upload map and B2 must agree on names, sizes and hashes."""
    file=WORK/(name+'-manifest.json');manifest=json.loads(file.read_text())
    uploaded=manifest['uploaded'];prefix='identity/database/'+name+'/'
    if manifest.get('name')!=name or '.backup' not in uploaded:return False
    local={str(p.relative_to(NATIVE/name)):p.stat().st_size for p in (NATIVE/name).rglob('*') if p.is_file() and p.name!='.lock'}
    if any(k not in uploaded or uploaded[k]['bytes']!=size for k,size in local.items()):return False
    expected={k:(v['bytes'],v['sha256']) for k,v in uploaded.items()}
    with file.open('rb') as f:expected['manifest.json']=(file.stat().st_size,hashlib.file_digest(f,'sha256').hexdigest())
    remote={v.file_name[len(prefix):]:(v.size,v.file_info.get('sha256')) for v,_ in bucket.ls(prefix,recursive=True)}
    return all(remote.get(k)==value for k,value in expected.items())

def prune_local(bucket,apply=False):
    """Remove superseded LOCAL snapshots once B2 is proven complete. Never touches B2.

    Keeps the latest snapshot plus the full it depends on. Anything without a
    completion manifest is left alone and protects its own bases.
    """
    report={'at':utc(),'apply':apply,'kept':[],'removed':[],'bytes':0,'skipped':[]}
    if (WORK/'database-active.json').exists() or not (WORK/'database-success.json').exists():return report
    for folder in NATIVE.glob('.deleting-*'):
        if apply and not STOP.is_set() and folder.is_dir() and not folder.is_symlink():shutil.rmtree(folder)
    latest=json.loads((WORK/'database-success.json').read_text())['name']
    names=sorted(p.name for p in NATIVE.iterdir() if re.fullmatch(r'\d{8}T\d{6}Z',p.name)
        and p.is_dir() and not p.is_symlink() and (p/'.backup').is_file())
    if latest not in names:raise RuntimeError('Latest local snapshot missing; cleanup refused')
    bases={name:native_base(name) for name in names}
    candidates={name for name in names if name<latest and (WORK/(name+'-manifest.json')).is_file()}
    def chain(name):
        while name:
            yield name
            name=bases.get(name)
    for name in names:
        if name==latest or name not in candidates:candidates.difference_update(chain(name))
    report['kept']=[name for name in names if name not in candidates]
    if not candidates:return report
    if not all(remote_complete(bucket,name) for name in chain(latest)):
        raise RuntimeError('Latest remote backup not proven complete; cleanup refused')
    # Newest first: an interruption can never leave an incremental without its base.
    for name in sorted(candidates,reverse=True):
        if STOP.is_set():break
        if not remote_complete(bucket,name):
            # Its bases must survive too.
            report['skipped']=[n for n in chain(name)]+[n for n in report['skipped']];break
        size=sum(p.stat().st_size for p in (NATIVE/name).rglob('*') if p.is_file())
        if apply:
            with (WORK/'retention-audit.jsonl').open('a') as f:
                f.write(json.dumps({'at':utc(),'action':'remove_superseded_local_snapshot','path':name,'bytes':size})+'\n');f.flush();os.fsync(f.fileno())
            trash=NATIVE/('.deleting-'+name);(NATIVE/name).rename(trash);shutil.rmtree(trash)
        report['removed'].append(name);report['bytes']+=size
    if apply:atomic(WORK/'local-prune-last.json',report)
    if report['removed'] or report['skipped']:print(json.dumps({'event':'local_prune',**report}),flush=True)
    return report

def database(bucket):
    if not dataset_verified():
        publish(database={'status':'waiting_for_verified_migration'});return
    active_file=WORK/'database-active.json'
    if active_file.exists():job=json.loads(active_file.read_text())
    else:
        ident=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        job={'name':ident,'id':str(uuid.uuid4()),'base':choose_base(),'scope':DATABASES,'started_at':utc(),'uploaded':{}}
        # Restore must use progress from BEFORE the database snapshot, never a
        # later operational archive's cursor without reconciliation.
        job['progress']=json.loads((ROOT/'state/progress.json').read_text())
        job['ingest_checkpoint']=json.loads((ROOT/'logs/ingest-checkpoint.json').read_text())
        form_cursor=ROOT/'state/form-provider-cursor.json'
        if form_cursor.exists():job['form_provider_cursor']=json.loads(form_cursor.read_text())
        job['snapshot_fence_before']=snapshot_fence()
        if job['snapshot_fence_before'] is None:raise RuntimeError('Publisher busy; postpone native snapshot')
        if ('form_commits' in job['snapshot_fence_before']) != ('form_provider_cursor' in job):
            raise RuntimeError('Form publisher activation changed during snapshot preparation')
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
    # Start large immutable files first so their hashing/multipart transfer can
    # overlap the small-file queue instead of becoming a long serial tail.
    files=sorted((p for p in (NATIVE/name).rglob('*') if p.is_file() and p.name!='.backup'),
        key=lambda p:(-p.stat().st_size,str(p)))
    if not upload_native_files(bucket,files,job,active_file):return
    # Native metadata and then the completion manifest are always published last.
    metadata=NATIVE/name/'.backup'
    if '.backup' not in job['uploaded']:
        job['uploaded']['.backup']=upload(bucket,metadata,'identity/database/'+name+'/.backup');atomic(active_file,job)
    if STOP.is_set():return
    files.append(metadata)
    manifest=WORK/(name+'-manifest.json')
    atomic(manifest,{**job,'completed_at':utc(),'note':'Restore full base chain before incremental; use the embedded older progress checkpoint.'})
    result=upload(bucket,manifest,'identity/database/'+name+'/manifest.json')
    result.update(name=name,base=job['base'],started_at=job['started_at'],completed_at=utc(),files=len(files),status='complete')
    atomic(WORK/'database-success.json',result);active_file.unlink();publish(database=result)
    print(json.dumps({'event':'database_backup_complete',**result}),flush=True)

def health():
    try:
        state=json.loads((WORK/'health.json').read_text());now=datetime.datetime.now(datetime.timezone.utc)
        fresh=lambda value,seconds:(now-datetime.datetime.fromisoformat(value)).total_seconds()<seconds
        database=json.loads((WORK/'database-success.json').read_text())
        started=database.get('started_at') or datetime.datetime.strptime(database['name'],'%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.timezone.utc).isoformat()
        max_age=int(os.environ.get('BACKUP_MAX_AGE_HOURS','36'))*3600
        return (fresh(state['heartbeat'],90) and fresh(state['operational']['completed_at'],26*3600)
            and fresh(database['completed_at'],max_age) and fresh(started,max_age)
            and not state.get('failed'))
    except Exception:return False

def retention(bucket,apply=False):
    """Only owned, rotated raw logs and terminal failed native snapshots qualify.

    Never delete a completed native snapshot or remote object. A raw log must have
    an exact replay acknowledgement, matching local SHA256, and verified B2 copy.
    """
    days=max(7,int(os.environ.get('BACKUP_RAW_RETENTION_DAYS','7')))
    cutoff=time.time()-days*86400
    manifest=json.loads((WORK/'raw-manifest.json').read_text())
    checkpoint=json.loads((ROOT/'logs/ingest-checkpoint.json').read_text())
    if checkpoint.get('version')!=1:raise RuntimeError('Unknown replay checkpoint; cleanup refused')
    report={'at':utc(),'apply':apply,'raw_retention_days':days,'raw_files':0,'raw_bytes':0,
        'failed_snapshots':0,'failed_snapshot_bytes':0,'job_logs_rotated':0,'job_logs_removed':0}
    journal=WORK/'retention-audit.jsonl'
    def record(action,path,size):
        with journal.open('a') as f:
            f.write(json.dumps({'at':utc(),'action':action,'name':path.name,'bytes':size})+'\n');f.flush();os.fsync(f.fileno())
    logs=sorted((ROOT/'logs').glob('requests-*.jsonl'),key=lambda p:p.stat().st_mtime)
    candidates=[]
    for source in logs[:-1]:
        if source.is_symlink():continue
        info=source.stat();entry=checkpoint['files'].get('/app/logs/'+source.name,{})
        remote=manifest.get(f'{source.name}/{info.st_size}',{})
        if (info.st_mtime>=cutoff or entry.get('offset')!=info.st_size or entry.get('ino')!=info.st_ino
            or entry.get('dev')!=info.st_dev or entry.get('pending')!=[] or remote.get('raw_bytes')!=info.st_size
            or remote.get('key')!=f'identity/raw/{source.name}/{info.st_size}.gz'):continue
        candidates.append((source,info,remote))
    def fingerprint(info):return (info.st_ino,info.st_dev,info.st_size,info.st_mtime_ns)
    def verify_raw(candidate):
        if STOP.is_set():return None
        source,info,remote=candidate
        acknowledged=bucket.get_file_info_by_name(remote['key'])
        if acknowledged.size!=remote['bytes'] or acknowledged.file_info.get('sha256')!=remote['sha256']:
            raise RuntimeError('Raw remote verification failed; cleanup refused')
        with source.open('rb') as f:digest=hashlib.file_digest(f,'sha256').hexdigest()
        if digest!=remote['raw_sha256']:raise RuntimeError('Raw local checksum changed; cleanup refused')
        if fingerprint(info)!=fingerprint(source.stat()):raise RuntimeError('Raw file changed during cleanup')
        return candidate
    def remove_batch(batch):
        # Durable verified intents precede unlink; a crash can leave extra local
        # copies, never an unverified deletion. Batch fsync avoids per-file stalls.
        with journal.open('a') as f:
            for source,info,_ in batch:
                f.write(json.dumps({'at':utc(),'action':'remove_verified_raw','name':source.name,'bytes':info.st_size})+'\n')
            f.flush();os.fsync(f.fileno())
        for source,info,_ in batch:
            if fingerprint(info)!=fingerprint(source.stat()):raise RuntimeError('Raw file changed before deletion')
            source.unlink();report['raw_files']+=1;report['raw_bytes']+=info.st_size
        publish(retention={**report,'phase':'raw_cleanup'})
    if apply:
        batch=[]
        with ThreadPoolExecutor(max_workers=upload_workers()) as pool:
            for verified in pool.map(verify_raw,candidates):
                if verified is not None:batch.append(verified)
                if len(batch)>=32:remove_batch(batch);batch=[]
            if batch:remove_batch(batch)
    else:
        report['raw_files']=len(candidates);report['raw_bytes']=sum(info.st_size for _,info,_ in candidates)
    # Protect completed manifests, active jobs and every native base reference.
    protected=set()
    for path in WORK.glob('*manifest.json'):
        value=json.loads(path.read_text())
        if isinstance(value,dict):protected.update(x for x in [value.get('name'),value.get('base')] if x)
    for path in [WORK/'database-active.json',WORK/'database-success.json']:
        if path.exists():
            value=json.loads(path.read_text());protected.update(x for x in [value.get('name'),value.get('base')] if x)
    for path in NATIVE.glob('*/.backup'):
        root=ET.parse(path).getroot();base=root.findtext('base_backup','')
        if base:
            match=re.fullmatch(r"File\('/var/lib/clickhouse/backups/(\d{8}T\d{6}Z)'\)",base)
            if not match:raise RuntimeError('Unknown native base reference; cleanup refused')
            protected.add(match.group(1))
    for path in WORK.glob('database-failure-*.json'):
        failure=json.loads(path.read_text());job=failure['job'];name=job['name']
        if (name in protected or not re.fullmatch(r'\d{8}T\d{6}Z',name)
            or failure['status']['status'] not in ['BACKUP_FAILED','BACKUP_CANCELLED']
            or datetime.datetime.fromisoformat(failure['at']).timestamp()>=cutoff):continue
        folder=NATIVE/name
        if not folder.is_dir() or folder.is_symlink():continue
        size=sum(p.stat().st_size for p in folder.rglob('*') if p.is_file())
        if apply:record('remove_terminal_failed_snapshot',folder,size);shutil.rmtree(folder)
        report['failed_snapshots']+=1;report['failed_snapshot_bytes']+=size
    # The worker opens each append independently; rename does not truncate writes.
    # Keep rotated logs for 30 days. Raw journals/DLQs/checkpoints are never matched.
    for name in ['ingest','identity-enrich','identity-backfill','identity-health','leg-health','identification-report']:
        path=ROOT/'logs'/(name+'.log')
        if path.is_file() and not path.is_symlink() and path.stat().st_size>=64*1024**2:
            if apply:path.rename(path.with_name(path.name+'.rotated-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')))
            report['job_logs_rotated']+=1
        for path in (ROOT/'logs').glob(name+'.log.rotated-*'):
            if not path.is_symlink() and path.stat().st_mtime<time.time()-30*86400:
                if apply:record('remove_old_job_log',path,path.stat().st_size);path.unlink()
                report['job_logs_removed']+=1
    atomic(WORK/'retention-last.json',report);publish(retention=report)
    return report

def database_due(now=None):
    if (WORK/'database-active.json').exists():return True
    try:
        previous=json.loads((WORK/'database-success.json').read_text())
        started=previous.get('started_at')
        if not started:started=datetime.datetime.strptime(previous['name'],'%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.timezone.utc).isoformat()
        return (now or time.time())-datetime.datetime.fromisoformat(started).timestamp()>=86400
    except (OSError,ValueError,KeyError):return True

def run(mode):
    os.umask(0o077);WORK.mkdir(mode=0o700,parents=True,exist_ok=True)
    if mode=='health':raise SystemExit(0 if health() else 1)
    # One writer owns manifests and native backup lineage, including manual runs.
    with (WORK/'writer.lock').open('a') as writer:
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
                resuming=(WORK/'database-active.json').exists()
                def recent(part):
                    try:return time.time()-datetime.datetime.fromisoformat(STATE[part]['completed_at']).timestamp()<3600
                    except (KeyError,ValueError,TypeError):return False
                if mode in ['once','operational'] or (mode=='daemon' and not (resuming and recent('operational'))):operational(bucket)
                if mode in ['once','raw'] or (mode=='daemon' and not (resuming and recent('raw'))):raw_logs(bucket)
                if mode in ['retention','retention-apply']:print(json.dumps(retention(bucket,apply=mode=='retention-apply')),flush=True)
                if mode in ['once','database'] or (mode=='daemon' and database_due()):database(bucket)
                # Cleanup must not stand in front of fresh/resumable backups. Even
                # if an old object's verification fails, the next due DB job runs.
                if mode=='daemon' and os.environ.get('BACKUP_RETENTION_ENABLED')=='1':retention(bucket,apply=True)
                if mode=='daemon' and os.environ.get('BACKUP_LOCAL_PRUNE_ENABLED')=='1':prune_local(bucket,apply=True)
                if mode=='prune-check':print(json.dumps(prune_local(bucket)),flush=True)
            except Exception as error:
                publish(failed=True,error_type=type(error).__name__)
                print(json.dumps({'event':'backup_failed','error_type':type(error).__name__}),flush=True)
                if mode!='daemon':raise SystemExit(1)
            if mode!='daemon':return
            # Wake hourly for operational/raw coverage and cleanup. Database cadence
            # is measured from snapshot START, not completion; active uploads resume.
            # Random retry delay: a fixed 300 s can stay in phase with the worker's
            # five-minute publications and reject every snapshot.
            if STOP.wait(random.uniform(60,240) if STATE.get('failed') else 3600):return

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('mode',choices=['daemon','once','operational','raw','database','health','retention','retention-apply','prune-check']);run(parser.parse_args().mode)
