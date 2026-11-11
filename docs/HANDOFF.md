LIVE VERIFIED BOT-PROTECTION UPDATE — 2026-11-11T10:54:52.395420+00:00. Supersedes older image/health observations below.

Capture, sole worker and new hourly bot-guard are LIVE on
identity-pixel/app:1.1.0-botguard2, exact image
sha256:005ebb2257d82c206ef05f439999d5b9cea80f5ee3e3f9b28a537857a5c543e0.
Source is main 2bddda5 plus uncommitted bot-protection changes; the image label
explicitly says working-tree. All seven owned services were healthy at verification.
Backup remains cutover3; ClickHouse/backup/tunnel were not recreated. Own edge is
back on capture:8876. Both temporary candidates exited cleanly and were removed;
bind-mounted JSONL is preserved. No second resolver or host cron was added.

Reviewed crawler signatures, including OAI-SearchBot, OAI-AdsBot, GPTBot and
ChatGPT-User, are blocked on both identity hosts at Cloudflare and before capture.
The resolver excludes matching historical observations; existing result records
are preserved. This is conservative signature filtering, not proven 99.9% bot
classification. Unknown candidates are queued for review, never auto-promoted or
IP-blocked. Read docs/BOT_PROTECTION.md for scope, hourly service and rollback.

The first botguard1 resolver attempt exposed a ClickHouse aggregate-alias error.
It was stopped, fixed with a qualified column in botguard2, and validated against
the actual source database. The new worker then completed two checkpoint windows
with zero error results, caught up to 2026-11-11T10:51:43Z at 10:53:59Z. Previous
checkpoint/outbox/backfill state was preserved, never reset. Daily backfill is
running with the original schedule still pending completion; it can delay later
incremental cycles. Provider/yield warnings remain visible and are not fixed by
bot filtering. Do not describe the full pipeline as permanently caught up.

The exact botguard2 image passed all 129 tests. Live source candidate and metadata
queries passed. Hourly guard passed 18 blocked probes and two browser controls;
latest successful check 2026-11-11T10:53:43Z. Twelve final public probes passed,
including ten bot rejections and two normal-browser responses. Private evidence:
migration/bot-guard-rollout/. Historical investigation:
docs/PIXEL_FETCH_REVIEW_2026-11-11.md (four OAI-labelled prior result IDs retained).

Full B2 remote backup/restore-chain validation and final standalone sign-off are
still PENDING. No readiness marker was created. Preserve shared originals, all
logs/checkpoints/outbox, and existing owner edits. Regenerate secrets/bot-guard.env
with the normal private configuration during restore; do not print credentials.

--- Earlier observations retained ---

LIVE VERIFIED UPDATE — 2026-11-11T00:33:51.433764+00:00. Supersedes older observations below.

Runtime cutover is LIVE. Source capture/worker use feed6 (code58924fd), backup
uses cutover3 (code69dcf2b). All six owned runtime services are healthy. Source
main is2bddda5; only the original three dirty owner files remain. Normal source
resolution is caught up, taking roughly12–16seconds per five-minute cycle.
Resolver/replay errors are zero in the confirmed runs. The rotating128-key
monitor sample has zero unresolved/error results and zero consumer scan failures.
Provider error/yield warnings still exist and remain visible for investigation.

API feed is LIVE atb7d45b6, with flag persisted in Infisical and host environment.
All seven API services are healthy;5,284unit +2,221integration passed,18existing
skips. Source intake collected20,000publications in about30seconds and correctly
paused/refilled at its bound. Matching acknowledged2,000publications and wrote
1,581link updates in its first two cycles; it is still draining backlog behind
builder readiness/event matching/profile writes. Do not claim whole-pipeline
catch-up is complete or all identity conflicts/provider failures are fixed.

The supervised native retry completed; its transient user unit is inactive.
Current native job20261111T001425Z is still copying, with its ID and older replay
checkpoints preserved. Its initial publisher-pause snapshot was verified and
attached before upgrading backup code. Future retries verify quiet results/feed/
commit versions and empty outbox before accepting snapshots; inconsistent or
unknown snapshots cannot upload. Actual backup-role fence and own-query cancel
checks passed. Eight tests passed in the exact cutover3 image. Cap128MiB/s,
future execution budget24h; current initial job retains its prior6h budget.
Operational archives were downloaded/hashed and raw snapshots uploaded. Full
remote database completion and complete restore-chain validation are PENDING.
No standalone-ready marker is fabricated. Keep originals and partial native jobs.

Temporary candidate/replay/recovery containers were removed; the stopped buffer
was also removed only after verified drainage and preserved bind-mounted logs.
No recurring host cron was added. Only the canonical worker owns resolution.
Read docs/CUTOVER_2026-11-10.md, docs/STANDALONE.md and docs/CHANGE_FEED.md for
recovery. Preserve all checkpoints/outbox/JSONL, shared DBs/grants and networks.
Use SSH IdentityAgent=none with the explicit key if the local SSH agent stalls;
that agent timeout did not mean the source server was down.

--- Earlier observations retained ---

LIVE UPDATE — November 11, 00:15 UTC. Supersedes older status below.

Capture AND sole canonical worker are LIVE/HEALTHY on app feed6, exact image
f22f737fb2f566fb6cea97e26e49243e6929fb77d5b3ef8a8a2f81e341d64afa, code58924fd.
Source resolver caught up at23:59 with zero errors; subsequent five-minute passes
take12–15seconds with acknowledged checkpoints and no resets. Dataset and feed
baseline verified; buffer finite frontier fully replayed; reader compatibility
cut over with old physical data/original grants preserved. Source main2eff0c1.
Public edge upstream is capture:8876. Temporary candidate drained/removed.
Old stopped buffer is retained for rollback; it is not an active writer.

DO NOT START ANOTHER RESOLVER. Worker owns replay/resolution/monitor/backfill.
Private source-cutover-verification.json verifies all five live source services,
fresh traffic, empty outbox, preserved buffer frontier and reader compatibility.
All126 app-image tests passed,5 backup-image tests passed. Exact UInt64 primary
matching and status-first lookup improvements are live. Current scoped backup
profile is21600seconds/128MiB/s; normal account query bounds remain120seconds.
Actual backup-account settings and10krow restore fingerprint were verified.

BACKUP REMAINS INCOMPLETE. Initial225527 timed out; failed job/files preserved.
Next234949 competed with live reads. Its daemon was STOPPED and its specific
native query cancellation was accepted; large native file copies are still
draining before terminal cancellation. DO NOT RESTART CLICKHOUSE TO FORCE IT.
The named transient user unit identity-pixel-capped-native-retry.service owns
one capped retry. It waits only for that exact job to become terminal, preserves
failed state, briefly pauses the canonical worker, recovers any outbox, starts
and verifies a fresh quiescent capped snapshot, then restores worker in finally.
If the old snapshot completes first, it resumes the existing verified upload.
Inspect systemctl --user status / journalctl --user -u for this exact unit,
migration/capped-native-retry.py, migration/capped-native-retry-result.json,
and state/backup/health.json. Do not launch another backup/controller manually.
No recurring host identity cron was added. Full remote completion and final
standalone-ready sign-off remain pending; original data and partial files stay.

API is currently on the separately deployed Everyinfra997b9aa. Only the identity
flag was changed in its host environment/Infisical; the guarded b7d45b6 release
is still running all required tests before live recreation. Do not call API
feed active until its actual worker says change-feed and business checks pass.
Source publication stays enabled. No customer pixel reinstall is required.

Read docs/CUTOVER_2026-11-10.md for measurements, current recovery and boundaries.
Preserve shared databases, grants, networks, all checkpoints, JSONL and outbox.

--- Earlier observations retained ---

LIVE UPDATE — November 10, 23:50 UTC. This supersedes older status below.

All graph/history/capture data and 9,081,192 baseline results/feed were verified.
Owned capture now runs healthy feed6, image f22f737fb2f566fb6cea97e26e49243e6929fb77d5b3ef8a8a2f81e341d64afa,
code58924fdaaf3f343e6a596ce00a93f2c00e44891f. Both public hosts use own edge/tunnel,
upstream capture:8876. Candidate was drained/removed; old stopped buffer is retained.
Old physical results and shared original databases remain preserved. Scoped API
compatibility readers now reach owned results/feed/commits, with original grants.

The finite old buffer frontier was fully replayed before resolver continuation,
zero pending ranges. Sole manual feed6 resolver is catching up; canonical worker
remains stopped until that run exits. Check migration/resolver-catchup-feed6-1.log
and state/progress.json, never start a second resolver or reset a checkpoint.
New status-first reads measured 6,648 ->377 ms on 1,000 actual IDs, full status
parity and 96% fewer bytes. Exact UInt64 primary lookup fixes a verified JavaScript
rounding false miss; cache algorithm revision invalidates old misses. All126 app
image tests passed. Bounded prior-window recheck finished with zero errors and
no new identities in that interval. Installed customer pixels need no change.

API remains results mode until source catch-up/business verification and guarded
API flag release. dataset-ready.json is legitimate; final standalone-ready is
absent. Do not fake readiness or rerun bootstrap over live publication history.

Initial native backup FAILED the inherited 120-second execution limit. Failure
job and partial files are preserved; full remote database backup is incomplete.
Operational and raw backups succeeded. Scoped backup timeout migration applied:
backup account21600 seconds, normal accounts remain120. New tested backup image
cutover2/56e4e26 passed5 guard/recovery tests and real10,000-row backup/restore
full-field parity. It preserves terminal failed jobs then permits fresh retry;
missing native status still fails closed. Operational/database manifests now
preserve older ingest checkpoint too. Fresh full snapshot is next while the sole
resolver is stopped between runs; retain originals until completed/verified.
Do not broadly reconcile Compose or delete original shared data/grants/networks.

--- Earlier observations retained ---

LIVE UPDATE 2026-11-10T22:38:51.011247+00:00: API identity optimization cutover

All 25 reference parts, 80 days of raw/payload history, 71 event-history days,
all five current capture tables and all 9,081,192 final results were verified.
The original three checkpoints remain byte-for-byte unchanged. dataset-ready.json
is legitimate and present; standalone-ready.json is still absent. The baseline
change-feed copy/fingerprint is running; no API feed activation yet.

Original identity capture and worker are stopped. Public identity hosts use the
healthy own tunnel/edge and temporary CH_WRITE=0 JSONL buffer. Do not start a
second resolver or broadly reconcile Compose. New tested application image is
identity-pixel/app:1.1.0-feed4 (source35d69b1); backup image is
identity-pixel/backup:1.1.0-cutover1 (sourcee1c753f). Neither normal source runtime
service has been cut over yet. New operational backup was downloaded/checksummed;
raw backup completed. Full native database backup has not started/completed.

Current source main is ceb75d4. Migration verification fixes bound FINAL reads
per day and normalize the cross-version nullable-port hash without omitting any
field. Backup starts only after verified dataset, avoiding the old circular
standalone-ready dependency. Its three guards passed inside the actual image.

Next: finish verified feed bootstrap; test real API reader credentials, ordered
committed pagination and complete row parity; atomically preserve/exchange the
old host result table; start target capture and gracefully switch edge; stop the
buffer and record/replay its finite JSONL frontier before the resolver advances.
Preserve progress, pending bytes, source originals, outbox and all grants. Then
resume sole resolver and verify catch-up before the guarded API flag release.

The older notes below describe earlier observations. Runtime and current manifests
take precedence. Logs: migration/feed-activation-bootstrap.log and
migration/final-dataset-verification.log.

--- Older observations ---

# Agent handoff: standalone identity migration

> API PIPELINE RESUME — 2026-11-10T21:16:10.776857+00:00:
> No migration copy/attach processes were active on repeated checks. The API
> pipeline work is resuming the remaining additive attachment/history/capture
> verification under migration/api-identity-cutover.lock. Original capture and
> worker remain stopped; temporary JSONL buffering stays live. No source data
> deletion, readiness assertion or reader switch is implied. Earlier handoff
> edits are preserved in migration/api-pipeline-before/.


> LIVE MIGRATION UPDATE — 2026-11-10 18:53 UTC (supersedes dated inventory below):
> Both DNS records now use the identity Cloudflare Tunnel. Edge currently proxies
> `identity-pixel-capture-buffer`, running app `1.1.0-rc1` with `CH_WRITE=0`:
> HTTP requests continue to append to shared project JSONL. The original worker
> is STOPPED; original capture is stopping with a 60-second grace period.
> A running stop job saves final checkpoints under `migration/quiesced-state/`.
> Final Compose now uses private networking, rc1 app/backup images, restricted
> backup mounts and a worker dataset-readiness guard. Do not start worker until
> reference/history/current capture/results are verified and `state/dataset-ready.json`
> is legitimately created. Graph and history transfers are still active; inspect
> process activity and logs before launching duplicates. Initial capture-copy
> attempt correctly refused while original capture was still stopping; rerun the
> `capture` migration action after both original containers are stopped.
> Source registry and tenants now checksum-match, including original versions.
> Public loader probes passed; 108 Node tests and isolated schema test passed.
> Own operational backup was downloaded and verified with restricted mounts.
> IP backup was independently rebuilt/redeployed without the identity mount;
> its four tests and fresh operational backup passed. Shared Caddy's two identity
> fallback routes now point to own edge port8874; other routes are unchanged.
> Still required: finish copies/checks, copy current capture and final result delta,
> reconcile reader endpoint, start final capture/worker, deploy backup daemon,
> verify live processing, remove temporary buffer, and refresh all final docs.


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
