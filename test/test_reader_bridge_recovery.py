#!/usr/bin/env python3
"""Explicit Docker integration check; uses isolated fixtures, never production data.

Run: python3 test/test_reader_bridge_recovery.py
Requires the pinned proxy image and the existing backup image's Python runtime.
"""
import ipaddress
import json
from pathlib import Path
import subprocess
import socket
import time
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
IMAGE = 'haproxy:3.2-alpine@sha256:7816a9801a6846b912bc37e48529808e2fa87c3c47992441940f68e393ebcfeb'
SERVER = '''from http.server import BaseHTTPRequestHandler, HTTPServer
import sys
class Handler(BaseHTTPRequestHandler):
 def do_GET(self):
  self.send_response(200);self.end_headers();self.wfile.write(sys.argv[1].encode())
 def log_message(self,*args):pass
HTTPServer(('0.0.0.0',9000),Handler).serve_forever()
'''


def docker(*args, check=True):
    return subprocess.run(['docker', *args], capture_output=True, text=True, check=check)


def wait_for(predicate, description, timeout=35):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise AssertionError(description)


def main():
    prefix = 'identity-bridge-test-' + uuid.uuid4().hex[:10]
    network, proxy, backend = prefix, prefix + '-proxy', prefix + '-db'
    observations = []
    try:
        docker('network', 'create', network)
        subnet = json.loads(docker('network', 'inspect', network).stdout)[0]['IPAM']['Config'][0]['Subnet']
        addresses = [str(ipaddress.ip_network(subnet).network_address + i) for i in [10, 11]]
        # Use an explicitly fixed port like production; Docker may reassign an
        # automatically allocated host port when a container restarts.
        with socket.socket() as reservation:
            reservation.bind(('127.0.0.1', 0))
            host_port = reservation.getsockname()[1]
        docker('run', '-d', '--name', proxy, '--network', network, '--user', '1000:1000',
               '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
               '--memory', '128m', '--pids-limit', '64', '--tmpfs', '/tmp:rw,size=16m,uid=1000,gid=1000',
               '--publish', f'127.0.0.1:{host_port}:9000', '-v',
               str(ROOT / 'deploy/reader-bridge.cfg') + ':/usr/local/etc/haproxy/haproxy.cfg:ro', IMAGE)
        mapping = json.loads(docker('inspect', proxy).stdout)[0]['NetworkSettings']['Ports']['9000/tcp']
        assert len(mapping) == 1 and mapping[0]['HostIp'] == '127.0.0.1'
        endpoint = 'http://127.0.0.1:' + mapping[0]['HostPort']

        def health():
            return docker('exec', proxy, 'wget', '-q', '-O', '/dev/null',
                          'http://127.0.0.1:8404/healthz', check=False).returncode == 0

        def body():
            with urllib.request.urlopen(endpoint, timeout=1) as response:
                return response.read().decode()

        # A missing backend must be unhealthy, while the proxy stays running.
        wait_for(lambda: docker('exec', proxy, 'wget', '-S', '-O', '/dev/null',
                                'http://127.0.0.1:8404/healthz', check=False).stderr.find('503') >= 0,
                 'Missing backend did not produce HTTP 503')
        observations.append('starts without backend; health reports 503')

        for address, marker in zip(addresses, ['first', 'replacement']):
            if marker == 'replacement':
                docker('rm', '-f', backend)
                wait_for(lambda: not health(), 'Backend disappearance was not detected')
            docker('run', '-d', '--name', backend, '--network', network, '--network-alias', 'clickhouse',
                   '--ip', address, '--memory', '64m', '--entrypoint', 'python3',
                   'identity-pixel/backup:1.1.0-cutover3', '-u', '-c', SERVER, marker)
            wait_for(lambda: body() == marker and health(), 'Proxy did not recover for ' + marker)
            observations.append(marker + ' backend reachable at ' + address)

        docker('restart', proxy)
        wait_for(lambda: body() == 'replacement' and health(), 'Proxy failed after restart')
        observations.append('proxy restart recovers without configuration changes')
        print(json.dumps({'passed': True, 'observations': observations}))
    finally:
        docker('rm', '-f', proxy, backend, check=False)
        docker('network', 'rm', network, check=False)


if __name__ == '__main__':
    main()
