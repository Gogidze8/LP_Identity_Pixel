import importlib.util,json,os,tempfile,threading,time,unittest,hashlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('backup',os.environ.get('IDENTITY_BACKUP_MODULE',str(Path(__file__).resolve().parents[1]/'scripts/backup.py')))
backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)

class UploadTests(unittest.TestCase):
 def setUp(self):backup.STOP.clear()
 def tearDown(self):backup.STOP.clear()
 def test_server_acknowledgement_is_validated_without_redundant_data_head(self):
  with tempfile.TemporaryDirectory() as d:
   source=Path(d)/'data';source.write_bytes(b'payload');digest=hashlib.sha256(b'payload').hexdigest()
   bucket=SimpleNamespace(upload_local_file=lambda **kw:SimpleNamespace(file_name=kw['file_name'],size=7,file_info={'sha256':digest}),
    get_file_info_by_name=lambda key: self.fail('No redundant data HEAD'))
   self.assertEqual(backup.upload(bucket,source,'identity/database/job/data')['sha256'],digest)
   bucket.upload_local_file=lambda **kw:SimpleNamespace(file_name=kw['file_name'],size=6,file_info={'sha256':digest})
   with self.assertRaisesRegex(RuntimeError,'Remote size/hash'):backup.upload(bucket,source,'identity/database/job/data')
 def test_bounded_parallelism_and_durable_failure_resume(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);native=root/'native';folder=native/'sample';folder.mkdir(parents=True)
   files=[folder/str(i) for i in range(12)]
   for p in files:p.write_text('data')
   job={'name':'sample','uploaded':{}};active=root/'active.json'
   concurrent=0;peak=0;lock=threading.Lock();calls=[]
   def upload(bucket,file,key):
    nonlocal concurrent,peak
    with lock:concurrent+=1;peak=max(peak,concurrent);calls.append(file.name)
    time.sleep(.02)
    with lock:concurrent-=1
    if file.name=='3':raise RuntimeError('network failure')
    return {'bytes':4,'key':key,'sha256':'x'}
   with patch.object(backup,'NATIVE',native),patch.object(backup,'publish'),patch.dict(os.environ,{'BACKUP_UPLOAD_WORKERS':'3'}),patch.object(backup,'upload',side_effect=upload):
    with self.assertRaisesRegex(RuntimeError,'network failure'):backup.upload_native_files(None,files,job,active)
   saved=json.loads(active.read_text());self.assertNotIn('3',saved['uploaded'])
   self.assertEqual(saved,job);self.assertEqual(peak,3)
   acknowledged=set(job['uploaded']);resumed=[]
   def success(bucket,file,key):resumed.append(file.name);return {'bytes':4,'key':key,'sha256':'x'}
   with patch.object(backup,'NATIVE',native),patch.object(backup,'publish'),patch.object(backup,'upload',side_effect=success):
    self.assertTrue(backup.upload_native_files(None,files,job,active))
   self.assertEqual(set(resumed),{p.name for p in files}-acknowledged)
   self.assertEqual(len(json.loads(active.read_text())['uploaded']),12)

 def test_stop_drains_inflight_and_does_not_schedule_more(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);folder=root/'sample';folder.mkdir();files=[folder/str(i) for i in range(8)]
   for p in files:p.write_text('data')
   job={'name':'sample','uploaded':{}}
   def upload(bucket,file,key):backup.STOP.set();return {'bytes':4,'key':key}
   with patch.object(backup,'NATIVE',root),patch.object(backup,'publish'),patch.object(backup,'upload',side_effect=upload):
    self.assertFalse(backup.upload_native_files(None,files,job,root/'active.json'))
   self.assertGreater(len(job['uploaded']),0);self.assertLess(len(job['uploaded']),8)

 def test_native_data_failure_never_publishes_metadata_or_completion(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);folder=root/'native/sample';folder.mkdir(parents=True)
   (folder/'data').write_text('data');(folder/'.backup').write_text('metadata')
   active=root/'database-active.json'
   active.write_text(json.dumps({'name':'sample','base':None,'id':'existing','uploaded':{},'snapshot_verified':True}))
   calls=[]
   def upload(bucket,file,key):calls.append(key);raise RuntimeError('failed upload')
   with patch.multiple(backup,WORK=root,NATIVE=root/'native'),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'upload',side_effect=upload):
    with self.assertRaisesRegex(RuntimeError,'failed upload'):backup.database(None)
   self.assertEqual(calls,['identity/database/sample/data'])
   self.assertTrue(active.exists());self.assertFalse((root/'database-success.json').exists())

 def test_database_age_is_checked_even_when_heartbeat_and_operational_are_fresh(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);now=backup.utc()
   (root/'health.json').write_text(json.dumps({'heartbeat':now,'operational':{'completed_at':now},'failed':False}))
   (root/'database-success.json').write_text(json.dumps({'started_at':now,'completed_at':'2020-01-01T00:00:00+00:00'}))
   with patch.object(backup,'WORK',root):
    self.assertFalse(backup.health())
    (root/'database-success.json').write_text(json.dumps({'started_at':now,'completed_at':now}));self.assertTrue(backup.health())
    (root/'database-success.json').write_text(json.dumps({'started_at':'2020-01-01T00:00:00+00:00','completed_at':now}));self.assertFalse(backup.health())

 def test_due_database_runs_before_cleanup_can_fail(self):
  with tempfile.TemporaryDirectory() as d:
   calls=[]
   def database(bucket):calls.append('database')
   def retention(bucket,apply):calls.append('retention');backup.STOP.set();raise RuntimeError('old archive unavailable')
   with patch.multiple(backup,WORK=Path(d),STATE={}),patch.dict(os.environ,{'BACKUP_RETENTION_ENABLED':'1'}),patch.object(backup,'publish'),patch.object(backup,'b2',return_value=None),patch.object(backup,'operational'),patch.object(backup,'raw_logs'),patch.object(backup,'database_due',return_value=True),patch.object(backup,'database',side_effect=database),patch.object(backup,'retention',side_effect=retention),patch.object(backup.threading,'Thread'),patch.object(backup.signal,'signal'):
    backup.run('daemon')
   self.assertEqual(calls,['database','retention'])

class RetentionTests(unittest.TestCase):
 def setUp(self):backup.STOP.clear()
 def fixture(self,root):
  for name in ['logs','work','native']:(root/name).mkdir()
  source=root/'logs/requests-old.jsonl';source.write_bytes(b'old raw log\n')
  os.utime(source,(time.time()-10*86400,)*2);s=source.stat()
  (root/'logs/requests-current.jsonl').write_text('current')
  checkpoint={'version':1,'files':{'/app/logs/'+source.name:{'offset':s.st_size,'ino':s.st_ino,'dev':s.st_dev,'pending':[]}}}
  (root/'logs/ingest-checkpoint.json').write_text(json.dumps(checkpoint))
  manifest={f'{source.name}/{s.st_size}':{'key':f'identity/raw/{source.name}/{s.st_size}.gz','bytes':8,'sha256':'compressed','raw_bytes':s.st_size,'raw_sha256':hashlib.sha256(source.read_bytes()).hexdigest()}}
  (root/'work/raw-manifest.json').write_text(json.dumps(manifest))
  bucket=SimpleNamespace(get_file_info_by_name=lambda key:SimpleNamespace(size=8,file_info={'sha256':'compressed'}))
  return source,checkpoint,bucket
 def run_retention(self,root,bucket,apply=True):
  with patch.multiple(backup,ROOT=root,WORK=root/'work',NATIVE=root/'native'),patch.object(backup,'publish'):
   return backup.retention(bucket,apply)
 def test_dry_run_then_only_verified_replayed_old_log_removed(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);source,_,bucket=self.fixture(root)
   self.assertEqual(self.run_retention(root,bucket,False)['raw_files'],1);self.assertTrue(source.exists())
   report=self.run_retention(root,bucket);self.assertEqual(report['raw_files'],1);self.assertFalse(source.exists())
   self.assertTrue((root/'logs/requests-current.jsonl').exists())
   self.assertTrue((root/'logs/ingest-checkpoint.json').exists())
 def test_pending_or_wrong_inode_preserves_raw(self):
  for field,value in [('pending',[{'start':0,'end':3}]),('ino',-1),('offset',0)]:
   with self.subTest(field=field),tempfile.TemporaryDirectory() as d:
    root=Path(d);source,checkpoint,bucket=self.fixture(root)
    checkpoint['files']['/app/logs/'+source.name][field]=value
    (root/'logs/ingest-checkpoint.json').write_text(json.dumps(checkpoint))
    self.assertEqual(self.run_retention(root,bucket)['raw_files'],0);self.assertTrue(source.exists())
 def test_remote_or_local_checksum_mismatch_never_deletes(self):
  for remote in [True,False]:
   with self.subTest(remote=remote),tempfile.TemporaryDirectory() as d:
    root=Path(d);source,_,bucket=self.fixture(root)
    if remote:bucket.get_file_info_by_name=lambda key:SimpleNamespace(size=8,file_info={'sha256':'wrong'})
    else:
     m=root/'work/raw-manifest.json';value=json.loads(m.read_text());next(iter(value.values()))['raw_sha256']='wrong';m.write_text(json.dumps(value))
    with self.assertRaisesRegex(RuntimeError,'cleanup refused'):self.run_retention(root,bucket)
    self.assertTrue(source.exists())
 def test_failed_snapshots_referenced_as_bases_are_preserved(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);_,_,bucket=self.fixture(root)
   old='20260101T000000Z';folder=root/'native'/old;folder.mkdir();(folder/'data').write_text('snapshot')
   failure={'job':{'name':old},'status':{'status':'BACKUP_FAILED'},'at':'2026-01-02T00:00:00+00:00'}
   (root/'work'/('database-failure-'+old+'.json')).write_text(json.dumps(failure))
   new=root/'native/20260201T000000Z';new.mkdir();(new/'.backup').write_text("<backup><base_backup>File('/var/lib/clickhouse/backups/"+old+"')</base_backup></backup>")
   self.assertEqual(self.run_retention(root,bucket)['failed_snapshots'],0);self.assertTrue(folder.exists())
   (new/'.backup').unlink()
   self.assertEqual(self.run_retention(root,bucket)['failed_snapshots'],1);self.assertFalse(folder.exists())
 def test_daily_schedule_uses_start_not_completion_and_active_always_resumes(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);(root/'database-success.json').write_text(json.dumps({'name':'20261204T090000Z','completed_at':'2026-12-04T20:00:00+00:00'}))
   now=backup.datetime.datetime(2026,12,5,10,tzinfo=backup.datetime.timezone.utc).timestamp()
   with patch.object(backup,'WORK',root):
    self.assertTrue(backup.database_due(now));self.assertFalse(backup.database_due(now-7200))
    (root/'database-active.json').write_text('{}');self.assertTrue(backup.database_due(now-7200))

if __name__=='__main__':unittest.main()
