import importlib.util,json,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('provision',Path(__file__).resolve().parents[1]/'scripts/provision.py')
provision=importlib.util.module_from_spec(spec);spec.loader.exec_module(provision)
class ProfileLimitsTests(unittest.TestCase):
 def test_only_backup_account_gets_long_native_snapshot_budget(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);(root/'secrets').mkdir();(root/'deploy').mkdir()
   (root/'secrets/credentials.json').write_text(json.dumps({key:'fixture-secret' for key in ['ingest','replay','source','host']}))
   deploy=Path(__file__).resolve().parents[1]/'deploy'
   for script in ('grants.sql','identity-read-grants.sql','reader-memory.sql'):
    (root/'deploy'/script).write_text((deploy/script).read_text())
   with patch.object(provision,'ROOT',root):provision.prepare()
   sql=(root/'secrets/bootstrap.sql').read_text()
   limits=[line for line in sql.splitlines() if 'max_execution_time=' in line]
   self.assertEqual(len(limits),6)
   self.assertEqual(len([line for line in limits if 'max_execution_time=86400' in line and 'identity_backup ' in line]),1)
   self.assertEqual(len([line for line in limits if 'max_execution_time=120,' in line]),5)
   bandwidth=[line for line in sql.splitlines() if 'max_backup_bandwidth=' in line]
   self.assertEqual(bandwidth,['ALTER USER identity_backup SETTINGS max_backup_bandwidth=134217728;'])
   for name in ('page','person'):
    self.assertIn(f'GRANT SELECT ON pixel.identity_results_by_{name}_v1 TO identity_reader;',sql)
   self.assertIn('GRANT SELECT ON pixel.identity_profile_generation_v1 TO pixel_identity_resolver;',sql)
   self.assertNotIn('GRANT SELECT ON system.parts',sql)
   bootstrap=(deploy/'bootstrap.sh').read_text()
   self.assertLess(bootstrap.index('identity-result-lookups.sql'),bootstrap.index('/run/secrets/bootstrap.sql'))
   self.assertLess(bootstrap.index('/run/secrets/bootstrap.sql'),bootstrap.index('/opt/identity/deploy/identity-read-grants.sql'))
   self.assertIn('max_block_size=512 MAX 512, max_threads=2 MAX 2',sql)
if __name__=='__main__':unittest.main()
