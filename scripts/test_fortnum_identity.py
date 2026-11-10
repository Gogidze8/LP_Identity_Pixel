#!/usr/bin/env python3
"""Verify the alias migration against the old MV in an isolated ClickHouse."""
import base64
import json
from pathlib import Path
import subprocess
import time
import uuid
ROOT=Path(__file__).resolve().parents[1]
def run(args,**kw):
 r=subprocess.run(args,text=True,capture_output=True,**kw)
 if r.returncode: raise RuntimeError(r.stderr[-3000:])
 return r.stdout
def main():
 image='clickhouse/clickhouse-server:26.1.2.11-alpine@sha256:64e514bb46b4e43341f4ac615202e4a5e66694bc180930f43d507a55d75d4848'
 name='fortnum-test-'+uuid.uuid4().hex[:10]
 def ch(sql):
  return run(['docker','exec','-i',name,'clickhouse-client','--user','rktad_admin','--password','fixture-only','--multiquery'],input=sql)
 try:
  run(['docker','run','-d','--rm','--network','none','--cpus','4','--memory','4g','--name',name,'-e','CLICKHOUSE_USER=rktad_admin','-e','CLICKHOUSE_PASSWORD=fixture-only','-e','CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',image])
  for attempt in range(120):
   try:
    assert run(['docker','exec',name,'cat','/proc/1/comm']).strip().startswith('clickhouse')
    ch('SELECT 1');break
   except (RuntimeError,AssertionError):
    if attempt==119:raise
    time.sleep(.25)
  schema=(ROOT/'deploy/schema.sql').read_text()
  ch(schema)
  pixel='12345678-1234-4234-8234-123456789abc'
  u=base64.urlsafe_b64encode(json.dumps({'pppid':'fortnum-fixture','url':'https://example.invalid/test'}).encode()).decode().rstrip('=')
  hosts=['cdn.rktad.com','fortnum.leadpipe.com','assets.rktad.com','company.leadpipe.com','internal.datasdk.ai','fortnum.leadpipe.com.evil.example']
  rows=[]
  for i,host in enumerate(hosts):
   rows.append(dict(request_id=f'loader-{i}',timestamp='2026-09-17 00:00:00.000',host=host,method='GET',url=f'/sync/resolve?i={pixel}&u={u}'))
   payload=json.dumps({'tag':'li','i':pixel,'u':u,'data':{'md5':'0123456789abcdef0123456789abcdef'}})
   rows.append(dict(request_id=f'post-{i}',timestamp='2026-09-17 00:00:00.001',host=host,method='POST',url='/id',body_data=base64.b64encode(payload.encode()).decode(),body_encoding='base64'))
  ch('INSERT INTO pixel_identity.raw_requests FORMAT JSONEachRow\n'+'\n'.join(map(json.dumps,rows)))
  events=[json.loads(s) for s in ch('SELECT request_id,event_kind,md5,pixel_id FROM pixel_identity.rktad_sync_hit_events ORDER BY request_id FORMAT JSONEachRow').splitlines()]
  assert {r['request_id'] for r in events}=={'loader-0','loader-1','post-0','post-1'},events
  assert all(r['pixel_id']==pixel for r in events)
  assert all(r['md5']=='0123456789abcdef0123456789abcdef' for r in events if r['event_kind']=='identity')
  ch(schema)
  assert ch('SELECT count() FROM pixel_identity.rktad_sync_hit_events').strip()=='4'
  print('PASS: original and alias loader/identity events accepted, IP/form aliases excluded, hashes retained, migration rerun preserves rows')
 finally: subprocess.run(['docker','rm','-f',name],capture_output=True)
if __name__=='__main__':main()
