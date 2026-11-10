#!/usr/bin/env python3
"""Verified, additive feed bootstrap while all result writers are stopped.

Does not create readiness markers, start workers, change credentials or remove
data. Run in the authoritative source checkout AFTER dataset migration has been
verified. A logical fingerprint of every consumer field must match before the
frontier becomes visible. Interrupted bootstraps can be rerun idempotently.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FIELDS = ('source,source_result_id,source_pixel_id,pppid,status,canonical_sha256,'
          'profile_pid_all,observed_at,loader_observed_at,confidence,payload,emitted_at,result_version')
SETTINGS = ' SETTINGS max_threads=2,max_memory_usage=4294967296,max_execution_time=600'
FINGERPRINT_SETTINGS = SETTINGS + ',max_final_threads=1,max_block_size=4096'


def query(sql):
    result = subprocess.run(['docker', 'exec', '-i', 'identity-pixel-clickhouse',
        'clickhouse-client', '--config-file', '/run/secrets/admin-client.xml', '--multiquery'],
        input=sql, text=True, capture_output=True, timeout=660)
    if result.returncode:
        directory = ROOT / 'migration'
        directory.mkdir(mode=0o700, exist_ok=True)
        file = directory / 'identity-feed-bootstrap-error.private.txt'
        file.write_text(result.stderr)
        file.chmod(0o600)
        raise RuntimeError('Feed bootstrap query failed; diagnostics retained privately')
    return [json.loads(line) for line in result.stdout.splitlines() if line]


def fingerprint(table):
    # Both sides have exactly the same typed columns. JSON serialization is
    # deterministic in ClickHouse, including nullable values and date precision.
    expr = FIELDS.replace('payload,', 'toJSONString(payload),')
    return query(f'SELECT count() AS n,sum(cityHash64(tuple({expr}))) AS sum,'
                 f'groupBitXor(cityHash64(tuple({expr}))) AS xor FROM {table} FINAL'
                 f" WHERE source='rktad'" + FINGERPRINT_SETTINGS + ' FORMAT JSONEachRow')[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--execute', action='store_true', help='perform the verified additive bootstrap')
    args = parser.parse_args()
    if not args.execute:
        print('Plan: verify dataset-ready and stopped worker; create feed tables; copy current results; '
              'compare complete fingerprints; acknowledge frontier; write private verification manifest.')
        return
    os.umask(0o077)
    ready = json.loads((ROOT / 'state/dataset-ready.json').read_text())
    if ready.get('verified') is not True:
        raise RuntimeError('Source dataset is not verified; finish the active migration first')
    running = subprocess.run(['docker', 'ps', '--format', '{{.Names}}'], text=True,
        capture_output=True, check=True).stdout.splitlines()
    if 'identity-pixel-worker' in running:
        raise RuntimeError('Stop the sole resolver worker before bootstrapping its feed')
    for file in Path('/proc').glob('[0-9]*/cmdline'):
        try:
            if any(arg.endswith(b'/identity-enrich.mjs') or arg == b'identity-enrich.mjs'
                   for arg in file.read_bytes().split(b'\0')):
                raise RuntimeError('A manual resolver is active; wait for it to stop')
        except (OSError, PermissionError):
            continue
    query((ROOT / 'deploy/identity-change-feed.sql').read_text())
    commits = query("SELECT source,committed_emitted_at,committed_source_result_id,version FROM pixel.identity_change_commits_v1 FINAL WHERE source='rktad' FORMAT JSONEachRow")
    if any((ROOT / 'state/change-feed-outbox').glob('*.json')):
        raise RuntimeError('Pending publication outbox must be recovered before bootstrap')
    expected = fingerprint('pixel.identity_results_v1')
    if int(expected['n']) == 0:
        raise RuntimeError('Refusing to certify an empty production identity dataset')
    actual = fingerprint('pixel.identity_changes_v1')
    if not commits and actual != expected:
        query(f'INSERT INTO pixel.identity_changes_v1 ({FIELDS}) SELECT {FIELDS}'
              " FROM pixel.identity_results_v1 FINAL WHERE source='rktad'" + SETTINGS + ',async_insert=0')
        actual = fingerprint('pixel.identity_changes_v1')
    if actual != expected:
        raise RuntimeError('Feed fingerprint mismatch; frontier remains unpublished')
    frontier = query("SELECT max(tuple(emitted_at,source_result_id)) AS cursor,max(result_version) AS version "
        "FROM pixel.identity_results_v1 FINAL WHERE source='rktad'" + SETTINGS + ' FORMAT JSONEachRow')[0]
    commit = {'source': 'rktad', 'committed_emitted_at': frontier['cursor'][0],
        'committed_source_result_id': frontier['cursor'][1], 'version': frontier['version']}
    evidence = {'verified': True, 'at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'fingerprint': actual, 'frontier': commit}
    references = []
    for manifest in sorted((ROOT / 'migration/graph').glob('*.json')):
        value = json.loads(manifest.read_text())
        references.append([value['database'], value['name'], sorted(
            [[part['name'], str(part['rows']), str(part['hash_of_all_files'])] for part in value['parts']])])
    if len(references) != 5:
        raise RuntimeError('Verified reference snapshot inventory is incomplete')
    evidence['reference_revision'] = hashlib.sha256(json.dumps(references, separators=(',', ':')).encode()).hexdigest()
    if commits:
        if len(commits) != 1 or {key: str(value) for key, value in commits[0].items()} != {key: str(value) for key, value in commit.items()}:
            raise RuntimeError('Existing acknowledged history is not a resumable baseline bootstrap; no frontier changed')
    else:
        query('INSERT INTO pixel.identity_change_commits_v1 SETTINGS async_insert=0 FORMAT JSONEachRow\n'
              + json.dumps(commit) + '\n')
    file = ROOT / 'migration/identity-feed-bootstrap.json'
    temporary = file.with_suffix('.tmp')
    temporary.write_text(json.dumps(evidence, indent=2) + '\n')
    temporary.replace(file)
    print(json.dumps({'verified': True, 'records': expected['n'], 'manifest': str(file.relative_to(ROOT)),
                      'reference_revision': evidence['reference_revision']}))


if __name__ == '__main__':
    main()
