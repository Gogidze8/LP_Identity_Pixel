"""Run with the real backup image SDK and isolated temporary directories."""
import importlib.util,json,os,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('backup',os.environ.get('IDENTITY_BACKUP_MODULE',str(Path(__file__).resolve().parents[1]/'scripts/backup.py')))
backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)

class BackupRecoveryTests(unittest.TestCase):
 def test_primary_fence_requires_consistent_publications_and_quiet_state(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory)
   with patch.object(backup,'ROOT',root),patch.object(backup,'ch') as query,patch.dict(os.environ,{'IDENTITY_PRIMARY_ENABLED':'1'}):
    row=dict(primary_results='8',primary_feed='8',primary_commits='8',primary_progress='10',primary_busy=False)
    for partial in [{},dict(row,primary_busy=True),dict(row,primary_commits='7')]:
     query.return_value=json.dumps(partial)
     self.assertIsNone(backup.snapshot_fence())
    query.return_value=json.dumps(row)
    self.assertEqual(backup.snapshot_fence(),row)
    self.assertIn('identity_primary_progress_v1',query.call_args.args[0])
    pending=root/'state/primary-outbox'
    pending.mkdir(parents=True)
    (pending/'pending.json').write_text('{}')
    self.assertIsNone(backup.snapshot_fence())

 def test_return_snapshot_checks_private_cursor_and_both_published_frontiers(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory)
   state=root/'state'
   state.mkdir()
   (state/'form-provider-cursor.json').write_text('{}')
   with patch.object(backup,'ROOT',root),patch.object(backup,'ch') as query,patch.dict(os.environ,{'IDENTITY_FORM_RETURNS_ENABLED':'1'}):
    row=dict(return_results='17',return_feed='17',return_commits='17',return_progress='20',return_rules='2026-03-01 10:00:00')
    query.return_value=json.dumps(row)
    self.assertEqual(backup.snapshot_fence(),row)
    self.assertIn('identity_form_return_progress_v1',query.call_args.args[0])
    self.assertIn('identity_form_browser_rules_v1',query.call_args.args[0])
    query.return_value=json.dumps(dict(row,return_commits='16'))
    self.assertIsNone(backup.snapshot_fence())
    query.return_value='{}'
    self.assertIsNone(backup.snapshot_fence())
    (state/'form-return-outbox').mkdir()
    (state/'form-return-outbox/pending.json').write_text('{}')
    query.reset_mock()
    self.assertIsNone(backup.snapshot_fence())
    query.assert_not_called()

 def test_optional_form_snapshot_requires_idle_publisher_and_consistent_clocks(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory)
   state=root/'state'
   state.mkdir()
   with patch.object(backup,'ROOT',root),patch.object(backup,'ch',return_value='{}') as query:
    self.assertEqual(backup.snapshot_fence(),{})
    self.assertNotIn('identity_form',query.call_args.args[0])
    (state/'form-provider-cursor.json').write_text('{}')
    query.return_value='{"form_results":"9","form_feed":"9","form_commits":"9"}'
    self.assertEqual(backup.snapshot_fence()['form_commits'],'9')
    self.assertIn('identity_form_changes_v1',query.call_args.args[0])
    query.return_value='{"form_results":"9","form_feed":"9","form_commits":"8"}'
    self.assertIsNone(backup.snapshot_fence())
    (state/'form-change-outbox').mkdir()
    (state/'form-change-outbox/pending.json').write_text('{}')
    query.reset_mock()
    self.assertIsNone(backup.snapshot_fence())
    query.assert_not_called()

 def test_terminal_native_failure_preserves_job_and_allows_new_checkpointed_attempt(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);work=root/'backup';work.mkdir();native=root/'native';native.mkdir()
   (root/'logs').mkdir();(root/'state').mkdir()
   (root/'logs/ingest-checkpoint.json').write_text('{"offset":12}')
   (root/'state/progress.json').write_text('{"completed_until":"2026-11-10T23:00:00Z"}')
   old={'name':'failed','id':'old-id','base':None,'uploaded':{},'progress':{'old':True}}
   active=work/'database-active.json';active.write_text(json.dumps(old))
   with patch.multiple(backup,ROOT=root,WORK=work,NATIVE=native),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'publish'),patch.object(backup,'ch',side_effect=['{"status":"BACKUP_FAILED"}','{"status":"BACKUP_FAILED"}']):
    with self.assertRaisesRegex(RuntimeError,'preserved failed job'):backup.database(None)
    self.assertFalse(active.exists())
    self.assertEqual(json.loads(next(work.glob('database-abandoned-*')).read_text()),old)
    failure=json.loads((work/'database-failure-failed.json').read_text())
    self.assertEqual(failure['status']['status'],'BACKUP_FAILED')
   queries=[]
   def stopped_query(sql,**kwargs):
    queries.append(sql)
    if sql.startswith('BACKUP '):raise RuntimeError('stop after new native command')
    return ''
   with patch.multiple(backup,ROOT=root,WORK=work,NATIVE=native),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'snapshot_fence',return_value={'results':'1','feed':'1','commits':'1'}),patch.object(backup,'publish'),patch.object(backup,'ch',side_effect=stopped_query):
    with self.assertRaisesRegex(RuntimeError,'stop after new native command'):backup.database(None)
   fresh=json.loads(active.read_text())
   self.assertNotEqual(fresh['id'],old['id'])
   self.assertEqual(fresh['ingest_checkpoint'],{'offset':12})
   self.assertEqual(fresh['progress'],{'completed_until':'2026-11-10T23:00:00Z'})
   self.assertEqual(len([q for q in queries if q.startswith('BACKUP ')]),1)

 def test_lost_status_keeps_active_job_instead_of_starting_duplicate(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);active=root/'database-active.json';job={'name':'active','id':'active-id','base':None,'uploaded':{}}
   active.write_text(json.dumps(job))
   with patch.multiple(backup,WORK=root,NATIVE=root/'native'),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'publish'),patch.object(backup,'ch',side_effect=['{"status":"CREATING_BACKUP"}','']):
    with self.assertRaisesRegex(RuntimeError,'status lost'):backup.database(None)
   self.assertEqual(json.loads(active.read_text()),job)

class SnapshotConsistencyTests(unittest.TestCase):
 def fixture(self,root):
  (root/'state').mkdir();(root/'logs').mkdir();(root/'backup').mkdir();(root/'native').mkdir()
  (root/'state/progress.json').write_text('{"completed_until":"2026-11-11T00:00:00Z"}')
  (root/'logs/ingest-checkpoint.json').write_text('{"offset":100}')

 def run_completed_snapshot(self,root,fences):
  calls=[];uploads=[]
  def query(sql,**kwargs):
   calls.append((sql,kwargs))
   job=json.loads((root/'backup/database-active.json').read_text())
   if sql.startswith('BACKUP '):
    folder=root/'native'/job['name'];folder.mkdir();(folder/'.backup').write_text('fixture metadata')
    return ''
   if 'SELECT status FROM' in sql:return ''
   return '{"status":"BACKUP_CREATED","num_files":1}'
  def upload(bucket,file,key):
   uploads.append(key);return {'key':key,'bytes':file.stat().st_size,'sha256':'fixture'}
  with patch.multiple(backup,ROOT=root,WORK=root/'backup',NATIVE=root/'native'),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'publish'),patch.object(backup,'snapshot_fence',side_effect=fences),patch.object(backup,'ch',side_effect=query),patch.object(backup,'upload',side_effect=upload):
   backup.database(None)
  return calls,uploads

 def test_only_quiet_complete_snapshot_is_uploaded_and_keeps_older_replay_boundary(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);self.fixture(root)
   fence={'results':'123','feed':'123','commits':'123'}
   calls,uploads=self.run_completed_snapshot(root,[fence,fence])
   self.assertEqual(len(uploads),2)
   self.assertTrue(uploads[-1].endswith('/manifest.json'))
   manifest=json.loads(next((root/'backup').glob('*-manifest.json')).read_text())
   self.assertTrue(manifest['snapshot_verified'])
   self.assertEqual(manifest['snapshot_fence_before'],manifest['snapshot_fence_after'])
   self.assertEqual(manifest['ingest_checkpoint'],{'offset':100})
   native=[c for c in calls if c[0].startswith('BACKUP ')][0]
   self.assertEqual(native[1]['query_id'],manifest['id'])
   self.assertFalse((root/'backup/database-active.json').exists())

 def test_concurrent_publication_rejects_even_a_completed_snapshot_without_upload(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);self.fixture(root)
   with patch.object(backup,'upload',side_effect=AssertionError('Rejected snapshot must not upload')):
    with self.assertRaisesRegex(RuntimeError,'Publication changed'):
     self.run_completed_snapshot(root,[{'results':'1'},{'results':'2'}])
   jobs=list((root/'backup').glob('database-abandoned-*'))
   self.assertEqual(len(jobs),1)
   self.assertTrue(json.loads(jobs[0].read_text())['snapshot_rejected'])
   self.assertFalse((root/'backup/database-success.json').exists())
   self.assertFalse(list((root/'backup').glob('*-manifest.json')))

 def test_pending_outbox_defers_before_starting_any_native_operation(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);self.fixture(root);outbox=root/'state/change-feed-outbox';outbox.mkdir();(outbox/'pending.json').write_text('{}')
   with patch.multiple(backup,ROOT=root,WORK=root/'backup',NATIVE=root/'native'),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'publish'),patch.object(backup,'ch',side_effect=AssertionError('Busy publisher must not start backup')):
    with self.assertRaisesRegex(RuntimeError,'Publisher busy'):backup.database(None)
   self.assertFalse((root/'backup/database-active.json').exists())

if __name__=='__main__':unittest.main()
