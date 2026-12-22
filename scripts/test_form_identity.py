#!/usr/bin/env python3
"""Exercise the optional form resolver on a disposable, loopback-only ClickHouse."""
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
CH = ('clickhouse/clickhouse-server:26.1.2.11-alpine@sha256:'
      '64e514bb46b4e43341f4ac615202e4a5e66694bc180930f43d507a55d75d4848')
GRANTS = """
GRANT SELECT ON pixel_identity.* TO identity_source;
ALTER USER identity_source SETTINGS readonly=2 CONST;
GRANT SELECT ON pixel.identity_results_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_hem_email_sources_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_changes_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_change_commits_v1 TO pixel_identity_resolver;
GRANT SELECT ON default.elixir_profile_serving_current TO pixel_identity_resolver;
GRANT SELECT ON default.elixir_profile_serving_normalized_hash_build_20260502 TO pixel_identity_resolver;
GRANT SELECT ON Production_Tables.elixir_flat TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_changes_v1 TO identity_reader;
ALTER USER identity_reader SETTINGS readonly=2 CONST;
"""


def docker(*args, body=None):
    return subprocess.run(['docker', *args], input=body, check=True, text=True,
                          capture_output=True, timeout=180, cwd=ROOT).stdout.strip()


def main():
    def stop(signum, _frame):
        raise SystemExit(128 + signum)

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    name = 'identity-form-test-' + uuid.uuid4().hex[:12]
    image = name + ':worker'
    container = None
    directory = tempfile.TemporaryDirectory()
    cluster = Path(directory.name) / 'fixture.xml'
    cluster.write_text('<clickhouse><backups><allowed_path>/var/lib/clickhouse/backups/</allowed_path></backups>'
                       '<remote_servers><identity_pixel_destination><shard><replica>'
                       '<host>127.0.0.1</host><port>9000</port><user>identity_reader</user>'
                       '</replica></shard></identity_pixel_destination></remote_servers></clickhouse>')
    cluster.chmod(0o644)
    try:
        docker('build', '--pull=false', '--network', 'none', '--quiet', '-t', image,
               '-f', 'deploy/Dockerfile.identity-forms', '.')
        container = docker('run', '-d', '--rm', '--pull', 'never', '--network', 'none',
                           '--cpus', '2', '--memory', '3g', '--name', name,
                           '-v', str(cluster) + ':/etc/clickhouse-server/config.d/fixture.xml:ro',
                           '--label', 'leadpipe.identity.form-test=true',
                           '-e', 'CLICKHOUSE_SKIP_USER_SETUP=1', CH)

        def ch(sql):
            return docker('exec', '-i', container, 'clickhouse-client', '--multiquery', body=sql)

        for attempt in range(100):
            try:
                ch('SELECT 1')
                break
            except subprocess.CalledProcessError:
                if attempt == 99:
                    raise
                time.sleep(.2)
        ch('CREATE USER identity_source; CREATE USER pixel_identity_resolver; CREATE USER identity_reader;'
           'CREATE USER intent_api_ro SETTINGS readonly=2 CONST, prefer_localhost_replica=0;')
        for script in ('schema', 'reference-schema', 'identity-results-v1', 'identity-result-lookups',
                       'identity-change-feed', 'identity-forms', 'identity-form-reader',
                       'identity-form-returns','identity-form-return-reader','identity-primary','identity-primary-reader'):
            ch((ROOT / 'deploy' / (script + '.sql')).read_text())
        ch(GRANTS)
        # A separate DB in the isolated server represents the host adapter. It
        # reads the real tables over loopback as the scoped reader.
        ch('CREATE DATABASE fixture_host; CREATE TABLE fixture_host.identity_change_commits_v1 '
           'AS pixel.identity_change_commits_v1 ENGINE=Memory;')
        for base in ('changes','results_by_page','results_by_person'):
            ch('CREATE TABLE fixture_host.identity_' + base + '_v1 AS pixel.identity_' + base + '_v1 ENGINE=Memory')
        adapter = (ROOT / 'deploy/host-identity-forms-compat.sql').read_text()
        adapter += '\n' + (ROOT / 'deploy/host-identity-form-returns-compat.sql').read_text()
        adapter += '\n' + (ROOT / 'deploy/host-identity-primary-compat.sql').read_text()
        ch(adapter.replace('pixel.identity_', 'fixture_host.identity_'))
        result = docker('run', '-i', '--rm', '--pull', 'never', '--network', 'container:' + container,
                        '--read-only', '--memory', '512m', '--cpus', '1', '--entrypoint', 'node',
                        '-e', 'ISOLATED_FORM_TEST=1', '--tmpfs', '/app/state:uid=1000,gid=1000,mode=0700',
                        '--tmpfs', '/var/lib/identity-forms:uid=1000,gid=1000,mode=0700', image,
                        '--input-type=module', body=(ROOT / 'scripts/test_form_identity.mjs').read_text() + '\n' +
                        (ROOT / 'scripts/test_primary.mjs').read_text())
        print(result)
        ch((ROOT / 'scripts/primary-accuracy.sql').read_text())
        print('PASS private accuracy report')
        # Re-applying the optional migration must never reset a nonempty frontier.
        ch((ROOT / 'deploy/identity-forms.sql').read_text())
        if ch("SELECT count() = 1 AND min(version) > 0 FROM pixel.identity_form_change_commits_v1 FINAL") != '1':
            raise RuntimeError('Frontier reset by migration')
        ch((ROOT / 'deploy/identity-form-returns.sql').read_text())
        if ch("SELECT count() = 1 AND min(version) > 0 FROM pixel.identity_form_return_change_commits_v1 FINAL") != '1':
            raise RuntimeError('Return frontier reset by migration')
        # Execute the four documented API queries, including named parameters,
        # with just the adapter grants. Only synthetic fixture rows are in scope.
        guide = (ROOT / 'docs/FORM_IDENTITY_API.md').read_text()
        cap, fetch, return_cap, return_fetch = [sql.replace('pixel.identity_', 'fixture_host.identity_')
                      for sql in re.findall(r'~~~sql\n(.*?)\n~~~', guide.replace(chr(96) * 3, '~~~'), re.S)]
        api = ('exec', '-i', container, 'clickhouse-client', '--user', 'intent_api_ro')
        until, last_id = docker(*api, body=cap).split('\t')
        rows = docker(*api, '--param_after_at=1970-01-01 00:00:00.000000', '--param_after_id=',
                      '--param_cap_at=' + until, '--param_cap_id=' + last_id, body=fetch)
        if len(rows.splitlines()) != 14:
            raise RuntimeError('Documented page SQL missed committed rows')
        until, last_id = docker(*api, body=return_cap).split('\t')
        rows = docker(*api, '--param_after_at=1970-01-01 00:00:00.000000', '--param_after_id=',
                      '--param_cap_at=' + until, '--param_cap_id=' + last_id, body=return_fetch)
        if len(rows.splitlines()) != 10:
            raise RuntimeError('Documented return SQL missed committed rows')
        print('PASS both documented API feeds with typed cursor parameters')
        primary_doc = (ROOT / 'docs/PRIMARY_BRIDGE.md').read_text()
        primary_cap, primary_page = [q.replace('pixel.identity_', 'fixture_host.identity_')
                                     for q in re.findall(r'~~~sql\n(.*?)\n~~~',primary_doc,re.S)]
        until,last_id = docker(*api,body=primary_cap).split('\t')
        after,previous = '1970-01-01 00:00:00.000000',''
        seen = set()
        for _ in range(10):
            page = docker(*api, '--param_after_at='+after, '--param_after_id='+previous,
                          '--param_cap_at='+until, '--param_cap_id='+last_id, body=primary_page)
            if not page:
                break
            for line in page.splitlines():
                cols=line.split('\t')
                point=(cols[-2],cols[1])
                if not (after,previous)<point<=(until,last_id):
                    raise RuntimeError('Primary bridge cursor or cap violation')
                seen.add(point)
                after,previous=point
        expected = ch('SELECT count() FROM pixel.identity_primary_changes_v1 FINAL')
        if len(seen)!=int(expected) or (after,previous)!=(until,last_id):
            raise RuntimeError('Primary reader pagination lost revisions')
        print('PASS documented primary reader pagination against the restricted host adapter')


        # A local round trip also checks that all native table definitions
        # and the publication frontier survive a restore into an empty database.
        tables = ['identity_form_' + suffix + '_v1' for suffix in
                  ('observations', 'results', 'changes', 'change_commits', 'evaluations',
                   'browser_rules','return_progress','return_results','return_changes','return_change_commits')]
        tables += ['identity_primary_' + suffix + '_v1' for suffix in
                   ('candidates','scopes','history','scores','progress','results','changes','change_commits',
                    'results_by_page','results_by_person')]
        ch((ROOT / 'deploy/identity-primary.sql').read_text())
        if ch("SELECT count() = 1 AND min(version) > 0 FROM pixel.identity_primary_change_commits_v1 FINAL") != '1':
            raise RuntimeError('Primary frontier reset by migration')
        path = "File('/var/lib/clickhouse/backups/form-snapshot')"
        ch('BACKUP ' + ', '.join('TABLE pixel.' + table for table in tables) + ' TO ' + path)
        ch('CREATE DATABASE restored; RESTORE ' + ', '.join(
            'TABLE pixel.' + table + ' AS restored.' + table for table in tables) + ' FROM ' + path)
        for table in tables:
            def checksum(database):
                return ch('SELECT count(),groupBitXor(cityHash64(toString(tuple(*)))) FROM '
                          + database + '.' + table + ' FINAL')
            if checksum('pixel') != checksum('restored'):
                raise RuntimeError('Restored fixture differs in ' + table)
        print('PASS local backup and restore checksums for both decision streams, browser rules, progress and observations')
    except subprocess.CalledProcessError as error:
        raise RuntimeError(error.stderr[-1700:]) from error
    finally:
        if container:
            subprocess.run(['docker', 'rm', '-fv', container], capture_output=True, timeout=60)
        directory.cleanup()
        subprocess.run(['docker', 'image', 'rm', image], capture_output=True, timeout=60)


if __name__ == '__main__':
    main()
