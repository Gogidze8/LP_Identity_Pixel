#!/usr/bin/env python3
"""Exercise the verified MD5 schema in an isolated temporary database only."""
import hashlib,json,pathlib,subprocess,uuid
ROOT=pathlib.Path(__file__).resolve().parents[1]
CLIENT=['docker','exec','-i','identity-pixel-clickhouse','clickhouse-client','--config-file','/run/secrets/admin-client.xml','--multiquery']
db='identity_md5_contract_'+uuid.uuid4().hex[:12]
def query(sql):
 r=subprocess.run(CLIENT,input=sql,text=True,capture_output=True,timeout=60)
 if r.returncode:raise RuntimeError('Isolated lookup query failed: '+r.stderr[:1500])
 return r.stdout

def row(email,verified=1,wrong_md5=False):
 normalized=email.strip().lower()
 return {'sha256_lc_hem':hashlib.sha256(normalized.encode()).hexdigest(),'md5_lc_hem':'0'*32 if wrong_md5 else hashlib.md5(normalized.encode()).hexdigest(),'email':email,'hash_verified':verified}
def insert(rows):query(f'INSERT INTO {db}.cracked_final FORMAT JSONEachRow\n'+'\n'.join(json.dumps(r) for r in rows)+'\n')
def count():return int(query(f'SELECT count() FROM {db}.identity_verified_md5_lookup_v1 FINAL'))
created=False
try:
 query(f'CREATE DATABASE {db}');created=True
 query(f'CREATE TABLE {db}.cracked_final AS crack.cracked_final')
 first=row('  lookup-before@example.invalid  ')
 insert([first,row('wrong@example.invalid',wrong_md5=True),row('unverified@example.invalid',verified=0)])
 ddl=(ROOT/'deploy/identity-verified-md5.sql').read_text().replace('pixel.',db+'.').replace('crack.cracked_final',db+'.cracked_final')
 query(ddl);assert count()==0,'MV must not implicitly populate historical rows'
 seed=(ROOT/'deploy/identity-verified-md5-seed.sql').read_text().replace('pixel.',db+'.').replace('crack.cracked_final',db+'.cracked_final')
 query(seed);assert count()==1,'Seed must include only cryptographically verified rows'
 second=row('lookup-after@example.invalid');insert([second,row('another-wrong@example.invalid',wrong_md5=True)])
 assert count()==2,'MV must automatically handle valid future inserts only'
 assert int(query(f'SELECT count() FROM {db}.identity_verified_sha256_lookup_v1 FINAL'))==2,'SHA mirror must follow seed and future inserts'
 query(seed);assert count()==2,'Repeated seed must preserve logical uniqueness'
 assert int(query(f'SELECT count() FROM {db}.identity_verified_sha256_lookup_v1 FINAL'))==2
 actual=json.loads(query(f"SELECT lower(hex(md5_bin)) md5,lower(hex(sha_bin)) sha,email FROM {db}.identity_verified_md5_lookup_v1 FINAL WHERE md5_bin=unhex('{first['md5_lc_hem']}') FORMAT JSONEachRow"))
 assert actual=={'md5':first['md5_lc_hem'],'sha':first['sha256_lc_hem'],'email':'lookup-before@example.invalid'}
 print('PASS: isolated seed, exact hash verification, future-insert MV, normalization, repeated seed and indexed lookup')
finally:
 if created:query(f'DROP DATABASE {db} SYNC')
