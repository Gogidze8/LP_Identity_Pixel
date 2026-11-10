#!/usr/bin/env python3
"""Exercise bounded migration FINAL on real wide cross-partition replacements."""
import json
import signal
import subprocess
import time
import uuid
import migrate_standalone as migration

IMAGE = ('clickhouse/clickhouse-server:26.1.2.11-alpine@sha256:'
         '64e514bb46b4e43341f4ac615202e4a5e66694bc180930f43d507a55d75d4848')
OLD_IMAGE = ('clickhouse/clickhouse-server:24.8-alpine@sha256:'
             'b002e56ed5c16e224c312527f6fcba7e77216fec5d7a88a7828f59efc614feb5')

def main():
    container = None
    old_container = None
    def stop(signum, _frame):
        raise SystemExit(128 + signum)
    for value in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(value, stop)
    def run(args, **kwargs):
        result = subprocess.run(args, capture_output=True, text=True, timeout=120, **kwargs)
        if result.returncode:
            raise RuntimeError(result.stderr[-1500:])
        return result.stdout
    def query(sql):
        return run(['docker','exec','-i',container,'clickhouse-client','--user','fixture',
            '--password','fixture-only','--multiquery'], input=sql)
    try:
        container = run(['docker','run','-d','--rm','--network','none','--cpus','2','--memory','3g',
            '--label','leadpipe.identity.feed-test=true','--name','identity-final-test-'+uuid.uuid4().hex[:8],
            '-e','CLICKHOUSE_USER=fixture','-e','CLICKHOUSE_PASSWORD=fixture-only',
            '-e','CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',IMAGE]).strip()
        for attempt in range(100):
            try:
                query('SELECT 1');break
            except RuntimeError:
                if attempt == 99:raise
                time.sleep(.2)
        query('CREATE TABLE fixture (day Date,key UInt64,value String,version UInt64) '
              'ENGINE=ReplacingMergeTree(version) PARTITION BY day ORDER BY key')
        for part in range(8):
            query("INSERT INTO fixture SELECT toDate('2026-09-01')+"+str(part)+",number,"
                "concat('version-"+str(part)+"-',repeat(hex(MD5(toString(number))),32)),"
                +str(part+1)+' FROM numbers(100000) SETTINGS max_threads=2,async_insert=0')
        # Every key spans eight partitions. Disabling cross-partition FINAL
        # would incorrectly certify 800,000 rows instead of 100,000.
        original = migration.query
        migration.query = lambda sql, source='host': query(sql)
        expected = migration.fingerprint('fixture FINAL','1','host')
        migration.query = lambda sql, source='target': query(sql.replace(
            'max_memory_usage=4294967296','max_memory_usage=201326592'))
        actual = migration.fingerprint('fixture FINAL','1','target')
        assert actual == expected and int(actual['n']) == 100000, (actual,expected)
        query('CREATE DATABASE pixel_identity; CREATE TABLE pixel_identity.raw_archive '
              '(timestamp DateTime64(3,\'UTC\'),request_id UInt64,value String,version UInt64,peer_port Nullable(UInt16)) '
              'ENGINE=ReplacingMergeTree(version) PARTITION BY toYYYYMMDD(timestamp) ORDER BY (timestamp,request_id)')
        for day in range(4):
            for version in (1,2):
                query("INSERT INTO pixel_identity.raw_archive SELECT toDateTime64('2026-09-01',3)+INTERVAL "
                    +str(day)+" DAY,number,concat('v"+str(version)+"-',repeat(hex(MD5(toString(number))),32)),"
                    +str(version)+',if(number%3=0,NULL,toNullable(toUInt16(number%65536))) FROM numbers(10000) SETTINGS max_threads=2,async_insert=0')
        expected_partitioned = migration.fingerprint('pixel_identity.raw_archive FINAL','1','host')
        actual_partitioned = migration.fingerprint('pixel_identity.raw_archive FINAL','1','target')
        assert actual_partitioned == expected_partitioned and int(actual_partitioned['n']) == 40000
        assert migration.partition_closed_final('pixel_identity.raw_archive FINAL')
        daily = [migration.history_day_fingerprint('pixel_identity.raw_archive','timestamp',f'2026-09-0{day}') for day in range(1,5)]
        assert sum(int(row['n']) for row in daily) == 40000
        assert sum(int(row['sum']) for row in daily) % (2**64) == int(expected_partitioned['sum'])
        xor = 0
        for row in daily:xor ^= int(row['xor'])
        assert xor == int(expected_partitioned['xor'])
        # Reproduce the actual 24.8 -> 26.1 migration with identical nullable
        # values; both the null flag and the port value must affect the hash.
        old_container = run(['docker','run','-d','--rm','--network','none','--cpus','1','--memory','2g',
            '--label','leadpipe.identity.feed-test=true','--name','identity-hash-old-'+uuid.uuid4().hex[:8],
            '-e','CLICKHOUSE_USER=fixture','-e','CLICKHOUSE_PASSWORD=fixture-only',
            '-e','CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',OLD_IMAGE]).strip()
        def old_query(sql):
            return run(['docker','exec','-i',old_container,'clickhouse-client','--user','fixture',
                '--password','fixture-only','--multiquery'],input=sql)
        for attempt in range(100):
            try:
                old_query('SELECT 1');break
            except RuntimeError:
                if attempt == 99:raise
                time.sleep(.2)
        fixture = ("CREATE DATABASE IF NOT EXISTS datasdk; CREATE TABLE datasdk.raw_requests "
            "(request_id String,timestamp DateTime64(3,'UTC'),peer_port Nullable(UInt16),body String) ENGINE=Memory; "
            "INSERT INTO datasdk.raw_requests VALUES ('a','2026-09-01',NULL,'same'),"
            "('b','2026-09-01',0,'same'),('c','2026-09-01',7,'same')")
        query(fixture);old_query(fixture)
        hashed = migration.fingerprint_hash('datasdk.raw_requests')
        comparison = f'SELECT request_id,toString({hashed}) h FROM datasdk.raw_requests ORDER BY request_id FORMAT JSONEachRow'
        parse = lambda output: [json.loads(line) for line in output.splitlines() if line]
        newer, older = parse(query(comparison)), parse(old_query(comparison))
        assert newer == older, (newer,older)
        # Same other fields: changing only NULL -> 0 -> 7 must change the hash.
        ports = (f"SELECT toString({hashed}) h FROM (SELECT 'same' request_id,toDateTime64('2026-09-01',3,'UTC') timestamp,"
            "arrayJoin([CAST(NULL AS Nullable(UInt16)),toNullable(toUInt16(0)),toNullable(toUInt16(7))]) peer_port,'same' body) FORMAT JSONEachRow")
        new_hashes,old_hashes = parse(query(ports)),parse(old_query(ports))
        assert new_hashes == old_hashes, (new_hashes,old_hashes)
        assert len({line['h'] for line in new_hashes}) == 3
        # A changed schema must not inherit the optimization on its name alone.
        query('RENAME TABLE pixel_identity.raw_archive TO pixel_identity.original_archive; '
              'CREATE TABLE pixel_identity.raw_archive AS fixture')
        migration.partition_closed_final.cache_clear()
        assert not migration.partition_closed_final('pixel_identity.raw_archive FINAL')
        migration.query = original
        print(json.dumps({'passed':True,'physical_rows':800000,'logical_rows':100000,
            'partitions':8,'bounded_memory_mib':192,'full_fingerprint_equal':True,
            'cross_partition_replacement_preserved':True,'partition_local_replacements':40000,
            'schema_drift_rejects_partition_shortcut':True,'daily_fingerprints_equal_full_reference':True,
            'nullable_hash_matches_24_8_and_26_1':True,'null_zero_nonzero_ports_distinct':True}))
    finally:
        for owned in (old_container,container):
            if owned:
                subprocess.run(['docker','rm','-f',owned],capture_output=True,timeout=30)

if __name__ == '__main__':
    main()
