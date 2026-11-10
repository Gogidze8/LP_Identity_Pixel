"""Run with the real backup image SDK and isolated temporary directories."""
import importlib.util,json,os,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('backup',os.environ.get('IDENTITY_BACKUP_MODULE',str(Path(__file__).resolve().parents[1]/'scripts/backup.py')))
backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)

class BackupRecoveryTests(unittest.TestCase):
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
   def stopped_query(sql):
    queries.append(sql)
    if sql.startswith('BACKUP '):raise RuntimeError('stop after new native command')
    return ''
   with patch.multiple(backup,ROOT=root,WORK=work,NATIVE=native),patch.object(backup,'dataset_verified',return_value=True),patch.object(backup,'publish'),patch.object(backup,'ch',side_effect=stopped_query):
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

if __name__=='__main__':unittest.main()
