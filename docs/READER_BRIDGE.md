# Stable identity reader bridge

Live since November 20, 2026. This is an inbound compatibility adapter, not a
dependency of identity capture, replay, graph resolution, or backups.

## Connection path

```text
External consumer: existing 100.106.15.79:8123 / :9000 and credentials
  -> host ClickHouse Distributed identity tables
  -> 127.0.0.1:19000 (fixed, host-only)
  -> identity-pixel-reader-bridge (HAProxy)
  -> Docker DNS clickhouse:9000
  -> identity-pixel-clickhouse
```

The host XML cluster `identity_pixel_destination` now targets loopback port
19000. It must never be changed back to a Docker container IP. Source credentials
remain private in `secrets/host-reader-bridge.xml`; the installed host configuration
is `/etc/clickhouse-server/config.d/identity-pixel-compat.xml`. The proxy contains
no database credentials and passes the existing native protocol/authentication
through unchanged. No external consumer configuration change is required.

Compose owns `reader-bridge`, using HAProxy 3.2.27 Alpine pinned to digest
`sha256:7816a9801a6846b912bc37e48529808e2fa87c3c47992441940f68e393ebcfeb`.
Configuration is `deploy/reader-bridge.cfg`. The container runs as UID/GID 1000,
with a read-only filesystem, dropped capabilities and a 128 MiB memory limit.
Only `127.0.0.1:19000` is published. Health port 8404 is container-loopback only.
The database itself remains internal-only, with no published port.

## Automatic recovery

- ClickHouse has an explicit `172.30.88.5` reservation in both Compose and its
  live Docker endpoint. This replaces the prior dynamic endpoint.
- The proxy uses Docker's embedded DNS (`127.0.0.11`), a short DNS refresh period,
  backend TCP checks and startup tolerance for a missing database. It follows
  address changes without editing the host bridge or restarting the consumer.
- Both database and proxy use `restart: unless-stopped`. Normal Docker/host
  restarts restore them; an intentionally stopped container must be started.
- The proxy health check returns 503 if its database backend is unavailable,
  and 200 when the backend is available. Check this alongside real authenticated
  reads; a TCP health check alone does not prove valid credentials or schemas.
- No extra resolver, host cron, or host-side IP-rewriting daemon was added.

This fixes the hard-coded container-address failure. It cannot guarantee that a
database, host, disk, credentials or network will never fail. In-flight requests
may fail during a restart; callers still need their normal retry behavior. No
whole-host reboot was performed because this VPS also owns unrelated services.

## Verification performed

The isolated Docker integration test used the exact proxy configuration and image:

1. Start proxy while its database name does not exist: process starts, health 503.
2. Start a fixture at one IP: forwarding becomes available.
3. Remove that fixture: health becomes unavailable.
4. Recreate the same DNS name at a different IP: forwarding recovers automatically.
5. Restart the proxy with the same explicitly published host port: reads recover.

Run it explicitly with `python3 test/test_reader_bridge_recovery.py`. It creates
isolated temporary containers/network, requires the existing backup image for a
Python HTTP fixture, and cleans up afterward. It never accesses production data.

The real dedicated ClickHouse was recreated with the same pinned image, data and
configuration mounts, user, limits and restart policy. Only its explicit network
reservation changed. Capture/ingress and unrelated databases were not recreated.
The sole worker and backup were stopped briefly and restarted afterward. Their
resolver/backfill checkpoints remained byte-identical while paused; no reset.
Results, change-feed and commit reads recovered through the unchanged host bridge.
Replay recovered 41 journaled records, reporting zero failures and zero pending
ranges. External consumer reads resumed. Full downstream backlog completion is
separate from this connectivity validation.

Private deployment evidence: `migration/reader-bridge-permanent-20261120/`.

## Checks and recovery

Read the current DEPLOYMENT.txt/HANDOFF before any operation. Inspect only selected
Docker fields; full inspect/config output can expose other services' credentials.

```sh
docker compose ps clickhouse reader-bridge
docker exec identity-pixel-reader-bridge wget -q -O - http://127.0.0.1:8404/healthz
docker inspect identity-pixel-clickhouse --format '{{json .NetworkSettings.Networks}}'
sudo -n clickhouse-client --query "SELECT cluster,host_name,port,errors_count FROM system.clusters WHERE cluster='identity_pixel_destination'"
sudo -n clickhouse-client --query "SELECT count() FROM (SELECT 1 FROM pixel.identity_results_v1 LIMIT 1) SETTINGS max_execution_time=10,skip_unavailable_shards=0"
```

Use bounded reads: broad freshness scans may correctly hit the existing reader
row limits. Never disable unavailable-shard errors or reset checkpoints to hide
an outage. Check change-feed and commit tables similarly when diagnosing consumers.

On restore, preserve the private reader credential and host compatibility config,
restore this Compose service/config, and reinstall the host XML with destination
`127.0.0.1:19000`. Reload host ClickHouse configuration, then verify authenticated
table reads before resuming consumers. Do not recreate shared networks, remove
shared tables/grants, or expose port 19000 on `0.0.0.0` or the Tailscale interface.
The proxy config is included in normal operational backups under `deploy/`;
the host reader credential must also be preserved as part of host recovery.

References: [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/),
[Docker restart policy](https://docs.docker.com/engine/containers/start-containers-automatically/),
[HAProxy DNS resolution](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/proxying-essentials/dns-resolution/).
