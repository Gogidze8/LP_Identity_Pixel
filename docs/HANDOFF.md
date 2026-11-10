# Agent handoff: standalone identity migration

Last verified: **2026-11-10 18:40 UTC**. This is a dated observation, not a live
status page. Recheck the commands and manifests below when resuming.

**Cutover is unfinished. Do not run a blanket `docker compose up`.**
`state/standalone-ready.json` was absent at verification. Existing production
capture and worker are healthy against the old databases. Private env files
already point to the new database; recreating containers would change behavior.

Read [DEPLOYMENT.txt](../DEPLOYMENT.txt), [AGENTS.md](../AGENTS.md), then this file.
[STANDALONE.md](STANDALONE.md) describes the intended final deployment/recovery.
The user requested complete Compose separation, local ClickHouse, a new B2 bucket,
and documentation. They also asked why Cloudflare was needed: the new tunnel is
optional, and no public DNS switch has been performed.

## Images

| Services | Image | Build/source |
|---|---|---|
| capture, worker | `identity-pixel/app:1.0.0` | Local [Dockerfile](../Dockerfile); Node 22.22.0 Alpine 3.22, pinned base digest |
| backup | `identity-pixel/backup:1.0.0` | Local [Dockerfile.backup](../Dockerfile.backup); Python 3.12 Alpine, pinned base digest; b2sdk 2.10.2 |
| clickhouse, db-init | `clickhouse/clickhouse-server:26.1.2.11-alpine` | Official image, digest pinned in Compose |
| edge | `caddy:2-alpine` | Official image, digest pinned in Compose |
| tunnel | `cloudflare/cloudflared:2026.10.7` | Official image, digest pinned in Compose |

[compose.yaml](../compose.yaml) is the authority for full external image digests,
service commands, mounts, and limits. The installed local image IDs at verification:

```text
identity-pixel/app:1.0.0
sha256:962c3497321bcfe60012bd0a6e99babba2c1cea8b253254e59433b2df3d648d2
identity-pixel/backup:1.0.0
sha256:840e7d7d79f97a2ce662b274ab2fdeb3fc8dc8c7d5ba201bcba0a444010a562f
ClickHouse image reference digest
sha256:64e514bb46b4e43341f4ac615202e4a5e66694bc180930f43d507a55d75d4848
```

Our two images are built locally; no remote registry publication was performed.
The running app image predates standalone source changes. Build/version the final
app image and update both capture and worker together before cutover. Building a
new tag does not update running containers. Browser contract release 1.0.7 is a
separate version from app container 1.0.0; preserve browser behavior.

`.dockerignore` limits app build context to source/scripts/package/Dockerfile.
`Dockerfile.backup.dockerignore` restricts the backup build context. Secrets and
database files must never be copied into images. Run locally built services as
UID/GID 1000:1000, as configured; ensure restored bind mounts are writable by them.

## ClickHouse

| Property | Dedicated target |
|---|---|
| Compose/container | `clickhouse` / `identity-pixel-clickhouse` |
| Version | 26.1.2.11 Alpine; official image, not a custom build |
| Application HTTP | `http://clickhouse:8123` on the Compose private network |
| Native TCP | `clickhouse:9000` on the private network |
| Fixed private IP | `172.30.88.2` |
| Network | `identity-pixel_identity_private`, internal, `172.30.88.0/24` |
| Public exposure | No published database ports; host can reach the private bridge IP |
| Data | `data/clickhouse` -> `/var/lib/clickhouse` |
| Logs | `data/clickhouse-logs` -> `/var/log/clickhouse-server` |
| Configuration | `deploy/clickhouse-config.xml` |
| Private auth | `secrets/clickhouse-users.xml`, `secrets/admin-client.xml` |
| Limits | 72 GiB container RAM; 64 GiB server RAM; 8 CPUs; bounded background pools |
| Native backup directory | `data/clickhouse/backups` |
| Initialization | `deploy/bootstrap.sh`, invoked by one-shot `db-init` |

Safe administration, with no credential in arguments:

```sh
docker compose exec -T clickhouse clickhouse-client \
  --config-file /run/secrets/admin-client.xml --query 'SELECT version()'
```

Local database inventory and definitions:

| Database/object | Purpose | Definition |
|---|---|---|
| `pixel_identity` | Raw requests, organized rows, payloads, ingest status, correlation events | `deploy/schema.sql` |
| `pixel_identity.*_archive`, local history/union views | Imported identity history without remote source dependencies | `deploy/history.sql`, `deploy/views.sql` |
| `pixel.identity_results_v1` | Versioned resolved identity results | `deploy/identity-results-v1.sql` |
| `pixel` registry/tenant objects | Resolver source selection and tenant configuration | `deploy/identity-results-v1.sql` |
| `pixel.identity_consumer_health_v1` | Consumer failure monitoring | `deploy/consumer-health.sql` |
| `MERGED.company` | Company reference data | `deploy/reference-schema.sql` |
| `crack.cracked_final` | Verified cracked-email fallback | `deploy/reference-schema.sql`, `deploy/identity-cracked-source.sql` |
| `NETNEW.md5_to_sha256` | Hash bridge | `deploy/reference-schema.sql` |
| `default.elixir_profile_serving_normalized_hash_build_20260502` | Primary profile source | `deploy/reference-schema.sql` |
| `default.elixir_profile_serving_current` | View of the primary source | `deploy/reference-schema.sql` |
| `Production_Tables.elixir_flat` | Flat profile reference | `deploy/reference-schema.sql` |

Reference data totals roughly 1.3 TiB compressed, before history/results/backups.
Schema initialization does not populate it. Independent physical copies are being
made from frozen parts; these are not remote views or hardlinks into another
project. Source originals are preserved. Subsequent reference refreshes need an
explicit validated import; no automatic cross-project synchronization is planned.

The old capture server is `ip2company-clickhouse` (24.8), reachable on host 8124
or old private address 172.30.87.11:8123. The old host graph/results server is
26.1.2.11 on host 8123/9000. They still serve production. Do not restart, recreate,
or delete these shared servers, their tables/accounts, or `rktad-backend`.

## Credentials and storage

Never print credential contents or use full `docker inspect`/rendered Compose
output. Inspect only selected non-secret fields. Private files are Git-ignored.

| Private path | Role |
|---|---|
| `secrets/credentials.json` | Existing ingest/replay/source/resolver credentials, preserved |
| `secrets/standalone-admin.json` | Dedicated database administrator |
| `secrets/standalone-accounts.json` | Dedicated reader/backup credentials and disabled-default password |
| `secrets/capture.env`, `secrets/worker.env` | Already generated for the new internal database endpoint |
| `secrets/bootstrap.sql` | Generated scoped grants and credential hashes; do not print |
| `secrets/b2.env` | New bucket/prefix-scoped runtime B2 key |
| `secrets/b2-provision.env` | Management credential found on this VPS and retained at the user's request |
| `secrets/backup.env` | Dedicated ClickHouse backup account |
| `secrets/tunnel.token` | Identity tunnel authentication |
| `secrets/host-reader-bridge.xml` | Optional host consumer bridge credential/configuration |

`scripts/configure.py` generates private standalone configuration and preserves
existing credentials/browser settings; it does not deploy. `scripts/provision.py`
prepares scoped SQL and invokes the target `db-init`; it no longer provisions the
old databases. Admin auth is restricted to database-local loopback. Application
roles are limited to the identity private subnet/loopback and scoped tables.

`logs/` contains durable request JSONL, replay checkpoint and job logs. `state/`
contains resolver/backfill progress and health. `migration/` contains private
before-config snapshots, part manifests, fingerprints and migration diagnostics.
Do not delete or reset them to obtain a clean-looking status.

## What is complete, and what is still live elsewhere

- Dedicated ClickHouse, edge and tunnel containers are running and healthy.
  `db-init` succeeded. Capture/worker remain the old live deployment.
- The new edge at host `127.0.0.1:8874` proxies the existing capture. Public hosts
  still use the old shared Caddy route through `127.0.0.1:8875`. Tunnel remote
  ingress is prepared for the two identity hosts only; DNS is not switched.
- Graph copying is in progress. Twelve parts had been attached at verification;
  this is not all source data. Reference merges were stopped on the target to
  preserve part comparisons. Check each manifest before resuming merges.
- Historic event import completed its recorded daily windows; payload history
  is still importing, with raw archive copying remaining. Consult the manifest,
  not a log's latest "copying" line, for acknowledged completion.
- Initial result snapshots for September, October and November were fingerprint
  verified. Results newer than the stored cutoff still need a final delta copy.
- Current capture tables, source registry/tenant verification, final result delta,
  worker relocation and public traffic cutover remain unfinished.
- A host `pixel.identity_results_compose_compat` Distributed table points to the
  target for testing. The original host `pixel.identity_results_v1` remains live
  and unchanged. No atomic reader cutover/archive rename has occurred.
- B2 bucket `leadpipe-identity-pixel-production` exists (private, SSE-B2 AES256),
  with a runtime key scoped to this bucket and the `identity/` prefix.
- Operational backup upload/download checksum verification succeeded. Seven raw
  JSONL snapshots were uploaded. A small native backup was uploaded, downloaded
  and restored with matching count/checksum. This is not a full production restore.
- The backup daemon is not deployed and `state/backup/database-success.json` is
  absent. The old IP project's operational backup still includes this folder.

## Resume safely

First inspect without reconciling services:

```sh
docker compose ps --format '{{.Service}} {{.Image}} {{.State}} {{.Health}}'
tail -n 5 migration/graph-copy.log migration/history-copy.log migration/results-copy.log
```

Existing long-running transfers may still be active. Check process activity before
starting a duplicate job. `scripts/migrate_standalone.py` supports `snapshot-graph`,
`attach-graph`, `history`, `results`, and `capture`. Part and history acknowledgements
are in `migration/graph-attached.json`, `migration/history-progress.json`, and
`migration/results-progress.json`. Errors are stored privately. Read the script
before use; it is migration tooling, not a daily scheduler.

Remaining work, in dependency order:

1. Finish copying and attaching all reference parts; validate source/target rows
   and part checksums. Finish identity-only raw/payload/event history and verify
   fingerprints. Preserve originals and snapshot evidence.
2. Finish final Compose topology: remove worker host networking and capture's
   external network dependency; add appropriate database/init dependencies; build
   the final app image. Do not start it against incomplete references.
3. Prepare continuous HTTP capture while stopping old DB writers. One proposed
   approach is a temporary collector using `CH_WRITE=0` to append JSONL during
   database cutover; this has not been deployed. Preserve headers, geo behavior,
   browser assets and replay coverage. Final ingress choice must remain explicit.
4. Stop original capture/worker DB writers, transfer current capture tables and
   final result updates, verify registry/tenant data, and preserve checkpoints.
   The `capture` helper requires both original containers stopped; it detaches
   the target raw-event materialized view during import and reattaches afterward.
   It requires no target writer during the copy. On interruption verify that the
   materialized view is attached before allowing new writes.
5. Bring up final capture/worker against owned data, verify acknowledged results
   and replay/checkpoint continuity, then switch the external reader compatibility
   endpoint without deleting old physical results. Preserve existing consumer
   scan-limit/provider alerts and verify they remain observable across the bridge.
6. Restrict the backup service's broad project bind mount before daemon deployment:
   the current `./:/project:ro` mount makes the management env readable, although
   the script excludes it from archives and does not load it. Use explicit required
   mounts so management credentials and unrelated private files are unavailable.
7. Start the independent backup daemon, verify a full database backup and completion
   manifest. Preserve all incremental bases. Remove the old IP backup's live mount
   and identity archive dependency only once replacement coverage is established.
8. Validate public capture, both hosts, provider behavior, resolver/monitor health,
   reader compatibility and backup recovery. Record actual readiness and update
   README, DEPLOYMENT, this handoff and STANDALONE to reflect the deployed state.

The earlier test run passed 108 Node tests and the isolated ClickHouse schema test.
Rerun relevant checks for new code/config changes. No source data deletion, account
removal, checkpoint reset, DNS cutover, or full migration completion is implied by
these earlier tests. During rollback reconcile new JSONL/results before switching
writers back; never overwrite acknowledged progress with an older saved cursor.
