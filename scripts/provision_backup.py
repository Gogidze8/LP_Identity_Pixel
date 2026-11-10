#!/usr/bin/env python3
"""Create private identity-only B2 bucket and least-privilege runtime key.

Management credentials are read from secrets/b2-provision.env, never mounted in
the backup service. Existing buckets, files, and application keys are untouched.
"""
from pathlib import Path
import base64, json, os, urllib.request

ROOT = Path(__file__).resolve().parents[1]
BUCKET = 'leadpipe-identity-pixel-production'

def run():
    os.umask(0o077)
    env = dict(line.split('=', 1) for line in (ROOT / 'secrets/b2-provision.env').read_text().splitlines() if '=' in line and not line.startswith('#'))
    auth = base64.b64encode((env['B2_APPLICATION_KEY_ID'] + ':' + env['B2_APPLICATION_KEY']).encode()).decode()
    request = urllib.request.Request('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', headers={'Authorization': 'Basic ' + auth})
    account = json.load(urllib.request.urlopen(request, timeout=30))
    api = account['apiInfo']['storageApi']['apiUrl']
    def call(name, body):
        request = urllib.request.Request(api + '/b2api/v2/' + name, data=json.dumps(body).encode(), headers={'Authorization': account['authorizationToken'], 'Content-Type': 'application/json'})
        return json.load(urllib.request.urlopen(request, timeout=30))
    buckets = call('b2_list_buckets', {'accountId': account['accountId'], 'bucketName': BUCKET})['buckets']
    bucket = buckets[0] if buckets else call('b2_create_bucket', {
        'accountId': account['accountId'], 'bucketName': BUCKET, 'bucketType': 'allPrivate',
        'defaultServerSideEncryption': {'mode': 'SSE-B2', 'algorithm': 'AES256'},
        'bucketInfo': {'owner': 'LP_Identity_Pixel'},
    })
    runtime = ROOT / 'secrets/b2.env'
    if not runtime.exists():
        key = call('b2_create_key', {'accountId': account['accountId'], 'keyName': 'identity-pixel-backup',
            'capabilities': ['listBuckets','listFiles','writeFiles','readFiles','readBucketEncryption'],
            'bucketId': bucket['bucketId'], 'namePrefix': 'identity/'})
        runtime.write_text('B2_APPLICATION_KEY_ID=' + key['applicationKeyId'] + '\nB2_APPLICATION_KEY=' + key['applicationKey'] + '\nB2_BUCKET=' + BUCKET + '\nB2_PREFIX=identity/\n')
        runtime.chmod(0o600)
    (ROOT / 'deploy/backup-bucket.json').write_text(json.dumps({'bucket': BUCKET, 'bucket_id': bucket['bucketId'], 'prefix': 'identity/', 'encryption': 'SSE-B2/AES256', 'public': False}, indent=2) + '\n')
    print(json.dumps({'bucket': BUCKET, 'bucket_id': bucket['bucketId'], 'runtime_key': 'private, bucket/prefix-scoped', 'encryption': 'SSE-B2/AES256'}))

if __name__ == '__main__':
    try: run()
    except Exception as error:
        print('Backup provisioning failed: ' + type(error).__name__ + '; credential-bearing response suppressed')
        raise SystemExit(1)
