#!/usr/bin/env python3
"""Prepare scoped SQL and apply this project's standalone database schema.

Uses existing secrets/credentials.json; never rotates credentials. Only the
identity-pixel-clickhouse service is modified. Restore reference data separately.
"""
from pathlib import Path
import hashlib, json, os, secrets, subprocess
ROOT = Path(__file__).resolve().parents[1]

def prepare():
    os.umask(0o077)
    private = ROOT / 'secrets'
    credentials = json.loads((private / 'credentials.json').read_text())
    extra_file = private / 'standalone-accounts.json'
    if not extra_file.exists():
        extra_file.write_text(json.dumps({name: secrets.token_urlsafe(48) for name in ['reader', 'backup']}) + '\n')
    extra = json.loads(extra_file.read_text())
    statements = []
    for name, password in [('identity_ingest', credentials['ingest']), ('identity_replay', credentials['replay']),
                           ('identity_source', credentials['source']), ('pixel_identity_resolver', credentials['host']),
                           ('identity_reader', extra['reader']), ('identity_backup', extra['backup'])]:
        digest = hashlib.sha256(password.encode()).hexdigest()
        statements.append(f"CREATE USER IF NOT EXISTS {name} IDENTIFIED WITH sha256_hash BY '{digest}' HOST IP '172.30.88.0/24', '127.0.0.1';")
        # Async backups inherit the account profile in the pinned ClickHouse version.
        # Keep normal queries bounded while allowing the dedicated backup account
        # enough time to copy the complete 1.3 TiB dataset.
        execution_seconds = 86400 if name == 'identity_backup' else 120
        statements.append(f"ALTER USER {name} SETTINGS max_memory_usage=4294967296, max_threads=2, max_execution_time={execution_seconds}, async_insert=0 CONST;")
        if name == 'identity_backup':
            statements.append('ALTER USER identity_backup SETTINGS max_backup_bandwidth=1073741824;')
    for table in ['raw_requests','organized','payloads','ingest_status','rktad_sync_hit_events']:
        statements.append(f'GRANT INSERT ON pixel_identity.{table} TO identity_ingest,identity_replay;')
    statements += [
        'GRANT SELECT ON pixel_identity.raw_requests TO identity_ingest,identity_replay;',
        'GRANT SELECT ON pixel_identity.ingest_status TO identity_replay;',
        'GRANT SELECT ON pixel_identity.* TO identity_source;',
        'ALTER USER identity_source SETTINGS readonly=2 CONST;',
        'GRANT SELECT ON pixel.identity_results_v1 TO identity_reader;',
        'GRANT SELECT ON pixel.identity_changes_v1 TO identity_reader;',
        'GRANT SELECT ON pixel.identity_change_commits_v1 TO identity_reader;',
        'ALTER USER identity_reader SETTINGS readonly=2 CONST, max_rows_to_read=10000000, max_bytes_to_read=4294967296;',
        'GRANT SELECT, BACKUP ON *.* TO identity_backup;',
    ]
    statements.append((ROOT / 'deploy/grants.sql').read_text())
    statements.append((ROOT / 'deploy/identity-read-grants.sql').read_text())
    statements.append((ROOT / 'deploy/reader-memory.sql').read_text())
    (private / 'bootstrap.sql').write_text('\n'.join(statements) + '\n')
    for file in [extra_file, private / 'bootstrap.sql']: file.chmod(0o600)

if __name__ == '__main__':
    prepare()
    subprocess.run(['docker','compose','run','--rm','db-init'], cwd=ROOT, check=True)
    print('Standalone identity schema and scoped grants applied; credentials preserved')
