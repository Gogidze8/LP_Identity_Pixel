#!/usr/bin/env python3
"""Generate private standalone configuration without displaying or rotating keys.

Run before first Compose startup, or after restoring secrets. Existing browser
settings (including country allowlist) are retained. Does not deploy services.
"""
from pathlib import Path
import hashlib,json,os,secrets,xml.etree.ElementTree as ET
from provision import prepare
ROOT=Path(__file__).resolve().parents[1]

def private(file,data):
    file.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    file.write_text(data);file.chmod(0o600)

def settings(file,updates):
    values={}
    if file.exists():
        values=dict(line.split('=',1) for line in file.read_text().splitlines() if '=' in line and not line.startswith('#'))
    values.update(updates)
    private(file,'\n'.join(key+'='+value for key,value in values.items())+'\n')

def configure():
    os.umask(0o077);folder=ROOT/'secrets';folder.mkdir(mode=0o700,exist_ok=True)
    credentials=folder/'credentials.json'
    if not credentials.exists():private(credentials,json.dumps({name:secrets.token_urlsafe(48) for name in ['ingest','replay','source','host']})+'\n')
    accounts=json.loads(credentials.read_text());admin_file=folder/'standalone-admin.json'
    if not admin_file.exists():private(admin_file,json.dumps({'user':'identity_admin','password':secrets.token_urlsafe(48)})+'\n')
    admin=json.loads(admin_file.read_text());prepare()
    extra_file=folder/'standalone-accounts.json';extra=json.loads(extra_file.read_text())
    if 'disabled_default' not in extra:
        extra['disabled_default']=secrets.token_urlsafe(48);private(extra_file,json.dumps(extra)+'\n')
    config=ET.Element('clickhouse');users=ET.SubElement(config,'users')
    for name,password in [('identity_admin',admin['password']),('default',extra['disabled_default'])]:
        user=ET.SubElement(users,name,{'replace':'replace'})
        ET.SubElement(user,'password_sha256_hex').text=hashlib.sha256(password.encode()).hexdigest()
        networks=ET.SubElement(user,'networks');ET.SubElement(networks,'ip').text='127.0.0.1'
        ET.SubElement(user,'profile').text='default';ET.SubElement(user,'quota').text='default'
        if name=='identity_admin':ET.SubElement(user,'access_management').text='1'
    private(folder/'clickhouse-users.xml',ET.tostring(config,encoding='unicode'))
    config=ET.Element('config')
    for name,value in [('user',admin['user']),('password',admin['password']),('host','127.0.0.1')]:ET.SubElement(config,name).text=value
    private(folder/'admin-client.xml',ET.tostring(config,encoding='unicode'))
    settings(folder/'capture.env',{'CH_HTTP_URL':'http://clickhouse:8123','CH_USER':'identity_ingest','CH_PASSWORD':accounts['ingest'],'CH_WRITE':'1','LISTENER_RESPONSE_MODE':'pixel'})
    settings(folder/'worker.env',{'CH_HTTP_URL':'http://clickhouse:8123','CH_USER':'identity_source','CH_PASSWORD':accounts['source'],
        'REPLAY_CH_USER':'identity_replay','REPLAY_CH_PASSWORD':accounts['replay'],
        'IDENTITY_SOURCE_CH_URL':'http://clickhouse:8123','IDENTITY_SOURCE_CH_USER':'identity_source','IDENTITY_SOURCE_CH_PASSWORD':accounts['source'],
        'IDENTITY_HOST_CH_URL':'http://clickhouse:8123','IDENTITY_HOST_CH_USER':'pixel_identity_resolver','IDENTITY_HOST_CH_PASSWORD':accounts['host'],
        'IDENTITY_STATE_DIR':'/app/state','IDENTITY_HEALTH_FILE':'/app/state/health.json','IDENTITY_CHECKPOINT_FILE':'/app/state/progress.json'})
    settings(folder/'bot-guard.env',{'CH_HTTP_URL':'http://clickhouse:8123','CH_USER':'identity_source','CH_PASSWORD':accounts['source']})
    settings(folder/'backup.env',{'BACKUP_CH_URL':'http://clickhouse:8123','BACKUP_CH_USER':'identity_backup','BACKUP_CH_PASSWORD':extra['backup']})
    for directory in ['data/clickhouse','data/clickhouse-logs','data/clickhouse/backups','state/backup','logs/edge']:(ROOT/directory).mkdir(mode=0o700,parents=True,exist_ok=True)
    print('Private standalone configuration prepared; credentials preserved')

if __name__=='__main__':configure()
