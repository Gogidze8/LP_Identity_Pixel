#!/usr/bin/env python3
"""Verify local hash:email files, import canonical emails and check both live indexes."""
import argparse
import hashlib
import json
import re
import subprocess
import time
from pathlib import Path

CLIENT = ['docker', 'exec', '-i', 'identity-pixel-clickhouse', 'clickhouse-client',
          '--config-file', '/run/secrets/admin-client.xml']
EMAIL = re.compile(r'[^@\s:\x00-\x1f\x7f]+@[^@\s:\x00-\x1f\x7f]+\.[^@\s:\x00-\x1f\x7f]+')

def query(sql, payload=''):
    result = subprocess.run(CLIENT + ['--query', sql], input=payload, text=True,
                            capture_output=True, timeout=120)
    if result.returncode:
        raise RuntimeError(f'ClickHouse request failed (exit {result.returncode})')
    return result.stdout

def load(path, algorithm, emails):
    accepted = canonical = lines = 0
    for lines, line in enumerate(path.read_bytes().splitlines(), 1):
        digest, sep, raw = line.partition(b':')
        if not sep or hashlib.new(algorithm, raw).hexdigest().encode() != digest.lower():
            raise ValueError(f'{algorithm} digest mismatch on line {lines}')
        email = raw.decode('utf-8', errors='strict').strip().lower()
        if not EMAIL.fullmatch(email):
            continue
        accepted += 1
        canonical += hashlib.new(algorithm, email.encode()).hexdigest().encode() == digest.lower()
        emails.add(email)
    print(algorithm, dict(rows=lines, valid_emails=accepted, exact_normalized=canonical))

def check_index(rows, algorithm):
    column = 'md5_bin' if algorithm == 'md5' else 'sha_bin'
    expected = {r[algorithm+'_lc_hem']: r['email'] for r in rows}
    if len(expected) != len(rows):
        raise RuntimeError('Conflicting normalized input hashes')
    found = set()
    hashes = list(expected)
    for start in range(0, len(hashes), 400):
        keys = ','.join(f"unhex('{h}')" for h in hashes[start:start+400])
        for line in query(f'SELECT DISTINCT lower(hex({column})) AS h,email FROM '
                          f'pixel.identity_verified_{algorithm}_lookup_v1 WHERE '
                          f'{column} IN ({keys}) FORMAT JSONEachRow').splitlines():
            row = json.loads(line)
            if row['email'] != expected[row['h']]:
                raise RuntimeError('Conflicting indexed email')
            found.add(row['email'])
    return found

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('md5', type=Path)
    parser.add_argument('sha256', type=Path)
    args = parser.parse_args()
    emails = set()
    for algorithm in ('md5', 'sha256'):
        load(getattr(args, algorithm), algorithm, emails)
    rows = [dict(md5_lc_hem=hashlib.md5(e.encode()).hexdigest(),
                 sha256_lc_hem=hashlib.sha256(e.encode()).hexdigest(),
                 email=e, hash_verified=1) for e in sorted(emails)]
    present = check_index(rows, 'md5') & check_index(rows, 'sha256')
    missing = [r for r in rows if r['email'] not in present]
    if missing:
        query('INSERT INTO crack.cracked_final (md5_lc_hem,sha256_lc_hem,email,hash_verified) '
              'SETTINGS async_insert=0 FORMAT JSONEachRow',
              ''.join(json.dumps(r)+'\n' for r in missing))
    start = time.monotonic()
    for algorithm in ('md5', 'sha256'):
        if check_index(rows, algorithm) != emails:
            raise RuntimeError(f'Incomplete {algorithm} index')
    print(dict(unique_emails=len(rows), previously_indexed=len(present), inserted=len(missing),
               indexed_readback_seconds=round(time.monotonic()-start, 3)))

if __name__ == '__main__':
    main()
