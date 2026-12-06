import importlib.util,json,os,tempfile,threading,unittest
from pathlib import Path
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('backup_progress',os.environ.get('IDENTITY_BACKUP_MODULE',str(Path(__file__).resolve().parents[1]/'scripts/backup.py')))
backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)

class ProgressTests(unittest.TestCase):
 def setUp(self):backup.STOP.clear()
 def tearDown(self):backup.STOP.clear()
 def test_health_is_atomic_private_without_fsync_but_durable_state_still_syncs_twice(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d)
   with patch.multiple(backup,WORK=root,STATE={}),patch.object(backup.os,'fsync') as sync:
    backup.publish(database={'phase':'upload'})
    self.assertEqual(sync.call_count,0)
    self.assertEqual(json.loads((root/'health.json').read_text())['database']['phase'],'upload')
    self.assertEqual((root/'health.json').stat().st_mode&0o777,0o600)
    backup.atomic(root/'active.json',{'uploaded':{}})
    self.assertEqual(sync.call_count,2)
   cyclic={};cyclic['self']=cyclic
   with self.assertRaises(ValueError):backup.atomic_observation(root/'health.json',cyclic)
   self.assertEqual(json.loads((root/'health.json').read_text())['database']['phase'],'upload')
   self.assertFalse(list(root.glob('*.tmp')))

 def test_checkpoint_configuration_is_bounded_and_defaults_are_explicit(self):
  with patch.dict(os.environ,{},clear=True):self.assertEqual(backup.progress_checkpoint_limits(),(256,30))
  for key,values in [('BACKUP_PROGRESS_BATCH_FILES',['0','4097','1.5','x']),
                     ('BACKUP_PROGRESS_INTERVAL_SECONDS',['0','301','nan','inf','x'])]:
   for value in values:
    with self.subTest(key=key,value=value),patch.dict(os.environ,{key:value}):
     with self.assertRaises(ValueError):backup.progress_checkpoint_limits()
  with patch.dict(os.environ,{'BACKUP_PROGRESS_BATCH_FILES':'4096','BACKUP_PROGRESS_INTERVAL_SECONDS':'300'}):
   self.assertEqual(backup.progress_checkpoint_limits(),(4096,300))

 def make_files(self,root,count=5):
  folder=root/'sample';folder.mkdir()
  files=[folder/str(i) for i in range(count)]
  for file in files:file.write_text('data')
  return files

 def test_batch_and_final_ack_commits_do_not_repeat_after_slow_health_publication(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);files=self.make_files(root);job={'name':'sample','uploaded':{}};commits=[];clock=[0.0]
   def persist(path,value):commits.append(len(value['uploaded']));clock[0]+=100
   def publish(**values):clock[0]+=100
   def upload(bucket,file,key):return {'key':key,'bytes':4,'sha256':'verified'}
   with patch.multiple(backup,NATIVE=root),patch.object(backup,'atomic',side_effect=persist),patch.object(backup,'publish',side_effect=publish),patch.object(backup.time,'monotonic',side_effect=lambda:clock[0]),patch.object(backup,'upload',side_effect=upload),patch.dict(os.environ,{'BACKUP_UPLOAD_WORKERS':'1','BACKUP_PROGRESS_BATCH_FILES':'2','BACKUP_PROGRESS_INTERVAL_SECONDS':'30'}):
    self.assertTrue(backup.upload_native_files(None,files,job,root/'active.json'))
   self.assertEqual(commits,[2,4,5])
   self.assertEqual(len(job['uploaded']),5)

 def test_interval_commits_under_continuous_small_acknowledgements(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);files=self.make_files(root);job={'name':'sample','uploaded':{}};commits=[];clock=[0.0];real_wait=backup.wait
   def tick_wait(*args,**kwargs):
    result=real_wait(*args,**kwargs);clock[0]+=1;return result
   def persist(path,value):commits.append(len(value['uploaded']));clock[0]+=100
   def upload(bucket,file,key):return {'key':key,'bytes':4}
   with patch.object(backup,'NATIVE',root),patch.object(backup,'publish'),patch.object(backup,'atomic',side_effect=persist),patch.object(backup,'wait',side_effect=tick_wait),patch.object(backup.time,'monotonic',side_effect=lambda:clock[0]),patch.object(backup,'upload',side_effect=upload),patch.dict(os.environ,{'BACKUP_UPLOAD_WORKERS':'1','BACKUP_PROGRESS_BATCH_FILES':'4096','BACKUP_PROGRESS_INTERVAL_SECONDS':'2'}):
    self.assertTrue(backup.upload_native_files(None,files,job,root/'active.json'))
   self.assertEqual(commits,[2,4,5])

 def test_queue_is_refilled_before_durable_progress_commit(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);files=self.make_files(root,2);job={'name':'sample','uploaded':{}};second_started=threading.Event()
   def upload(bucket,file,key):
    if file.name=='1':second_started.set()
    return {'key':key,'bytes':4}
   def persist(path,value):
    if len(value['uploaded'])==1:self.assertTrue(second_started.wait(2),'next bounded upload must overlap checkpoint fsync')
   with patch.object(backup,'NATIVE',root),patch.object(backup,'publish'),patch.object(backup,'atomic',side_effect=persist),patch.object(backup,'upload',side_effect=upload),patch.dict(os.environ,{'BACKUP_UPLOAD_WORKERS':'1','BACKUP_PROGRESS_BATCH_FILES':'1'}):
    self.assertTrue(backup.upload_native_files(None,files,job,root/'active.json'))

 def test_lost_progress_commit_resumes_from_disk_and_never_publishes_false_completion(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);native=root/'native';native.mkdir();files=self.make_files(native)
   (native/'sample/.backup').write_text('metadata')
   active=root/'database-active.json'
   job={'name':'sample','id':'sample','base':None,'started_at':backup.utc(),'snapshot_verified':True,'uploaded':{}}
   backup.atomic(active,job);real_atomic=backup.atomic;calls=[]
   def upload(bucket,file,key):calls.append(key);return {'key':key,'bytes':file.stat().st_size,'sha256':'verified'}
   def fail_checkpoint(path,value):
    if path==active and len(value['uploaded'])>=4:raise OSError('progress fsync failed')
    real_atomic(path,value)
   env={'BACKUP_UPLOAD_WORKERS':'1','BACKUP_PROGRESS_BATCH_FILES':'2','BACKUP_PROGRESS_INTERVAL_SECONDS':'30'}
   with patch.multiple(backup,WORK=root,NATIVE=native),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'publish'),patch.object(backup,'upload',side_effect=upload),patch.object(backup,'atomic',side_effect=fail_checkpoint),patch.dict(os.environ,env):
    with self.assertRaisesRegex(OSError,'fsync failed'):backup.database(None)
   saved=json.loads(active.read_text());self.assertEqual(len(saved['uploaded']),2)
   self.assertFalse((root/'database-success.json').exists())
   self.assertFalse(any(key.endswith('/.backup') or key.endswith('/manifest.json') for key in calls))
   calls.clear()
   with patch.multiple(backup,WORK=root,NATIVE=native),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'publish'),patch.object(backup,'upload',side_effect=upload),patch.dict(os.environ,env):backup.database(None)
   self.assertEqual(set(calls[:-2]),{'identity/database/sample/'+file.name for file in files if file.name not in saved['uploaded']})
   self.assertEqual(calls[-2:],['identity/database/sample/.backup','identity/database/sample/manifest.json'])
   self.assertFalse(active.exists())
   self.assertEqual(json.loads((root/'database-success.json').read_text())['files'],6)
   self.assertEqual(len(json.loads((root/'sample-manifest.json').read_text())['uploaded']),6)

if __name__=='__main__':unittest.main()
