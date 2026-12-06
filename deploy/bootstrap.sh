#!/bin/sh
set -eu
for script in reference-schema.sql identity-results-v1.sql identity-change-feed.sql schema.sql history.sql views.sql consumer-health.sql identity-cracked-source.sql identity-verified-md5.sql identity-verified-md5-source.sql identity-backfill-graph-cache.sql; do
    clickhouse-client --config-file /run/secrets/admin-client.xml --multiquery < "/opt/identity/deploy/$script"
done
if ! clickhouse-client --config-file /run/secrets/admin-client.xml --multiquery < /run/secrets/bootstrap.sql >/dev/null 2>/tmp/identity-bootstrap-error; then
    echo 'Scoped account provisioning failed; credential-bearing diagnostics suppressed' >&2
    exit 1
fi
echo 'Standalone identity schema ready'
