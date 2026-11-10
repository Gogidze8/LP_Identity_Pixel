#!/usr/bin/env python3
"""Real ClickHouse feed correctness and index-pruning test, isolated from production."""
import json
from pathlib import Path
import re
import signal
import subprocess
import time
import uuid
import bootstrap_identity_feed as bootstrap

ROOT = Path(__file__).resolve().parents[1]
IMAGE = ('clickhouse/clickhouse-server:26.1.2.11-alpine@sha256:'
         '64e514bb46b4e43341f4ac615202e4a5e66694bc180930f43d507a55d75d4848')


def main():
    name = 'identity-feed-test-' + uuid.uuid4().hex[:10]
    owned_container = None
    def interrupted(signum, _frame):
        raise SystemExit(128 + signum)
    for signum in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, interrupted)

    def run(args, **kwargs):
        result = subprocess.run(args, capture_output=True, text=True, timeout=120, **kwargs)
        if result.returncode:
            raise RuntimeError(result.stderr[-2000:])
        return result.stdout

    def ch(sql):
        return run(['docker', 'exec', '-i', name, 'clickhouse-client', '--user', 'fixture',
                    '--password', 'fixture-only', '--multiquery'], input=sql)

    def rows(sql):
        return [json.loads(line) for line in ch(sql + ' FORMAT JSONEachRow').splitlines() if line]

    try:
        owned_container = run(['docker', 'run', '-d', '--rm', '--network', 'none', '--cpus', '2', '--memory', '3g',
             '--label', 'leadpipe.identity.feed-test=true', '--name', name,
             '-e', 'CLICKHOUSE_USER=fixture', '-e', 'CLICKHOUSE_PASSWORD=fixture-only',
             '-e', 'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1', IMAGE]).strip()
        for attempt in range(100):
            try:
                ch('SELECT 1')
                break
            except RuntimeError:
                if attempt == 99:
                    raise
                time.sleep(.2)
        ch((ROOT / 'deploy/identity-results-v1.sql').read_text())
        ch((ROOT / 'deploy/identity-change-feed.sql').read_text())
        # Random result IDs deliberately reproduce the original ID/time key mismatch.
        ch("INSERT INTO pixel.identity_results_v1 (source,source_result_id,source_pixel_id,pppid,"
           "input_hash_type,input_hash,status,observed_at,emitted_at,updated_at,result_version,payload) "
           "SELECT 'rktad',lower(hex(SHA256(toString(number)))),"
           "toUUID('10000000-0000-4000-8000-000000000001'),concat('fixture-',toString(number)),"
           "'sha256',repeat('a',64),'not_found',toDateTime64('2026-11-01',3),"
           "fromUnixTimestamp64Micro(1794300000000000+toInt64(number)),"
           "fromUnixTimestamp64Micro(1794300000000000+toInt64(number)),"
           "toUInt64(1794300000000000+number),'{\"resolved\":false}' FROM numbers(262144) "
           "SETTINGS max_threads=2,async_insert=0")
        fields = ('source,source_result_id,source_pixel_id,pppid,status,canonical_sha256,profile_pid_all,'
                  'observed_at,loader_observed_at,confidence,payload,emitted_at,result_version')
        copy = f'INSERT INTO pixel.identity_changes_v1 ({fields}) SELECT {fields} FROM pixel.identity_results_v1 FINAL SETTINGS async_insert=0'
        ch(copy)
        ch(copy)  # A bootstrap retry must preserve every publication, once under FINAL.
        assert int(rows('SELECT count() n FROM pixel.identity_changes_v1 FINAL')[0]['n']) == 262144
        # Exercise the actual bootstrap fingerprint, including JSON and retried
        # publications, with a smaller memory bound than production.
        bootstrap.query = lambda sql: [json.loads(line) for line in ch(sql.replace(
            'max_memory_usage=4294967296','max_memory_usage=134217728')).splitlines() if line]
        assert bootstrap.fingerprint('pixel.identity_changes_v1') == bootstrap.fingerprint('pixel.identity_results_v1')
        frontier = rows("SELECT max(tuple(emitted_at,source_result_id)) cursor,max(result_version) version "
                        "FROM pixel.identity_results_v1 FINAL")[0]
        ch('INSERT INTO pixel.identity_change_commits_v1 SETTINGS async_insert=0 FORMAT JSONEachRow\n' + json.dumps({
            'source': 'rktad', 'committed_emitted_at': frontier['cursor'][0],
            'committed_source_result_id': frontier['cursor'][1], 'version': frontier['version']}))
        page = ("SELECT source_result_id,emitted_at,toJSONString(payload) payload_json "
                "FROM pixel.identity_changes_v1 FINAL PREWHERE source='rktad' "
                "AND emitted_at>=fromUnixTimestamp64Micro(1794300000250000) "
                "AND (emitted_at,source_result_id)>(fromUnixTimestamp64Micro(1794300000250000),'') "
                "AND (emitted_at,source_result_id)<=(fromUnixTimestamp64Micro(1794300000262143),repeat('f',64)) "
                "ORDER BY emitted_at,source_result_id LIMIT 1000")
        first = rows(page)
        assert len(first) == 1000 and all(json.loads(r['payload_json']) == {'resolved': False} for r in first)
        explain = ch('EXPLAIN indexes=1 ' + page)
        granules = [(int(a), int(b)) for a, b in re.findall(r'Granules: (\d+)/(\d+)', explain)]
        assert any(selected < total for selected, total in granules), explain
        # The indexed feed must retain changed negatives as well as successful results.
        ch("INSERT INTO pixel.identity_changes_v1 SELECT source,source_result_id,source_pixel_id,pppid,"
           "'success',toNullable(repeat('a',64)),profile_pid_all,observed_at,loader_observed_at,confidence,"
           "'{\"email\":\"fixture@example.invalid\"}',fromUnixTimestamp64Micro(1794300000300000),"
           "toUInt64(1794300000300000) FROM pixel.identity_changes_v1 FINAL LIMIT 1 SETTINGS async_insert=0")
        bounded = rows("SELECT count() n FROM pixel.identity_changes_v1 FINAL WHERE emitted_at <= "
                       "(SELECT committed_emitted_at FROM pixel.identity_change_commits_v1 FINAL WHERE source='rktad')")
        assert int(bounded[0]['n']) == 262144, bounded
        ch("INSERT INTO pixel.identity_resolution_checks_v1 VALUES ('rktad',repeat('a',64),"
           "toDateTime64('2026-11-10 10:00:00',6),repeat('b',64),123),"
           "('rktad',repeat('a',64),toDateTime64('2026-11-10 10:00:01',6),repeat('c',64),124)")
        assert int(rows('SELECT max(version) version FROM pixel.identity_resolution_checks_v1')[0]['version']) == 124
        assert rows('SELECT reference_revision FROM pixel.identity_resolution_checks_v1 FINAL')[0]['reference_revision'] == 'c' * 64
        ch('OPTIMIZE TABLE pixel.identity_resolution_checks_v1 FINAL')
        assert int(rows('SELECT max(version) version FROM pixel.identity_resolution_checks_v1')[0]['version']) == 124
        assert rows('SELECT reference_revision FROM pixel.identity_resolution_checks_v1 FINAL')[0]['reference_revision'] == 'c' * 64
        # DDL reapplication must be additive, never reset committed progress.
        ch((ROOT / 'deploy/identity-change-feed.sql').read_text())
        assert int(rows('SELECT count() n FROM pixel.identity_changes_v1 FINAL')[0]['n']) == 262145
        print(json.dumps({'passed': True, 'fixture_rows': 262144,
                          'feed_page_rows': len(first), 'granule_selections': granules,
                          'checks': ['idempotent bootstrap', 'keyset seek', 'JSON fidelity',
                                     'uncommitted visibility fence', 'additive DDL',
                                     'complete bootstrap fingerprint under 128 MiB']}))
    finally:
        if owned_container:
            subprocess.run(['docker', 'rm', '-f', owned_container], capture_output=True, timeout=30)


if __name__ == '__main__':
    main()
