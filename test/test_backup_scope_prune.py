import importlib.util,json,os,tempfile,time,unittest,hashlib,datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('backup',os.environ.get('IDENTITY_BACKUP_MODULE',str(Path(__file__).resolve().parents[1]/'scripts/backup.py')))
backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)
A,B,C,D='20261101T000000Z','20261102T000000Z','20261103T000000Z','20261104T000000Z'

class Bucket:
 def __init__(self):self.files={}
 def ls(self,prefix,recursive=False):
  return [(SimpleNamespace(file_name=k,size=s,file_info={'sha256':h}),None) for k,(s,h) in self.files.items() if k.startswith(prefix)]

class Base(unittest.TestCase):
 def setUp(self):
  backup.STOP.clear();self.tmp=tempfile.TemporaryDirectory();r=Path(self.tmp.name);self.work=r/'w';self.native=r/'n';self.work.mkdir();self.native.mkdir();self.bucket=Bucket()
  self.p=patch.multiple(backup,WORK=self.work,NATIVE=self.native);self.p.start()
 def tearDown(self):self.p.stop();self.tmp.cleanup();backup.STOP.clear()
 def snap(self,name,base=None,manifest=True,scope=None,started=None):
  f=self.native/name;(f/'data').mkdir(parents=True);(f/'data/x.bin').write_text('payload '+name);(f/'.lock').write_text('l')
  ref="<base_backup>File('/var/lib/clickhouse/backups/%s')</base_backup>"%base if base else ''
  (f/'.backup').write_text('<config>'+ref+'</config>')
  if not manifest:return
  up={}
  for rel in ['data/x.bin','.backup']:
   raw=(f/rel).read_bytes();h=hashlib.sha256(raw).hexdigest();up[rel]={'key':'k','bytes':len(raw),'sha256':h};self.bucket.files['identity/database/'+name+'/'+rel]=(len(raw),h)
  m=self.work/(name+'-manifest.json');m.write_text(json.dumps({'name':name,'base':base,'scope':scope or backup.DATABASES,'started_at':started or backup.utc(),'uploaded':up}))
  raw=m.read_bytes();self.bucket.files['identity/database/'+name+'/manifest.json']=(len(raw),hashlib.sha256(raw).hexdigest())
 def success(self,name,base=None):(self.work/'database-success.json').write_text(json.dumps({'name':name,'base':base}))
 def left(self):return sorted(p.name for p in self.native.iterdir())

class ScopeTests(Base):
 def test_people_tables_excluded_and_product_data_kept(self):
  for x in ['elixir_flat','Production_Tables','NETNEW','normalized_hash_build']:self.assertNotIn(x,backup.DATABASES)
  for x in ['DATABASE pixel_identity','DATABASE pixel,','DATABASE MERGED','DATABASE crack','elixir_profile_serving_current']:self.assertIn(x,backup.DATABASES)
 def test_no_success_takes_full(self):self.assertIsNone(backup.choose_base())
 def test_incrementals_always_use_the_full(self):
  self.snap(A);self.success(A);self.assertEqual(backup.choose_base(),A)
  self.snap(B,A);self.success(B,A);self.assertEqual(backup.choose_base(),A)
 def test_old_scope_expired_missing_or_chained_base_takes_full(self):
  self.snap(A,scope='old');self.success(A);self.assertIsNone(backup.choose_base())
  old=(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(days=7)).isoformat()
  self.snap(B,started=old);self.success(B);self.assertIsNone(backup.choose_base())
  self.snap(C,A);self.snap(D,C);self.success(D,C);self.assertIsNone(backup.choose_base())
  self.success('20261110T000000Z');self.assertIsNone(backup.choose_base())

class PruneTests(Base):
 def test_keeps_latest_and_its_full_only(self):
  self.snap(A);self.snap(B,A);self.snap(C);self.snap(D,C);self.success(D,C);before=dict(self.bucket.files)
  self.assertEqual(backup.prune_local(self.bucket)['removed'],[B,A]);self.assertEqual(len(self.left()),4)
  backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[C,D]);self.assertEqual(self.bucket.files,before)
 def test_superseded_incremental_removed_same_full(self):
  self.snap(A);self.snap(B,A);self.snap(C,A);self.success(C,A);backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A,C])
 def test_active_job_or_missing_success_deletes_nothing(self):
  self.snap(A);self.snap(B);backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A,B])
  self.success(B);(self.work/'database-active.json').write_text('{}');backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A,B])
 def test_incomplete_latest_remote_refuses(self):
  self.snap(A);self.snap(B);self.success(B);del self.bucket.files['identity/database/'+B+'/data/x.bin']
  with self.assertRaisesRegex(RuntimeError,'not proven'):backup.prune_local(self.bucket,True)
  self.assertEqual(self.left(),[A,B])
 def test_bad_remote_hash_or_manifest_keeps_snapshot_and_bases(self):
  self.snap(A);self.snap(B,A);self.snap(C);self.success(C);k='identity/database/'+B+'/data/x.bin';good=self.bucket.files[k];self.bucket.files[k]=(good[0],'bad')
  backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A,B,C])
  self.bucket.files[k]=good;del self.bucket.files['identity/database/'+B+'/manifest.json'];backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A,B,C])
 def test_unknown_local_file_keeps_snapshot(self):
  self.snap(A);self.snap(B);self.success(B);(self.native/A/'data/extra').write_text('z');backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A,B])
 def test_unmanifested_snapshot_protects_bases_and_other_folders_untouched(self):
  self.snap(A);self.snap(B,A,manifest=False);self.snap(C);self.success(C);(self.native/'restore-probe').mkdir()
  backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A,B,C,'restore-probe'])
 def test_missing_latest_or_unknown_base_refuses(self):
  self.snap(A);self.success(B)
  with self.assertRaisesRegex(RuntimeError,'missing'):backup.prune_local(self.bucket,True)
  self.snap(B);(self.native/A/'.backup').write_text('<config><base_backup>S3(x)</base_backup></config>')
  with self.assertRaisesRegex(RuntimeError,'Unknown native base'):backup.prune_local(self.bucket,True)
  self.assertEqual(self.left(),[A,B])
 def test_interrupted_removal_is_finished(self):
  self.snap(A);self.success(A);(self.native/'.deleting-x').mkdir();backup.prune_local(self.bucket,True);self.assertEqual(self.left(),[A])

if __name__=='__main__':unittest.main()
