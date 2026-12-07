# Standalone identity deployment

This document describes the dedicated Compose deployment and recovery procedures.
Runtime capture and resolution have cut over to the project's dedicated database;
original shared datasets are preserved. Full restore rehearsal and final standalone
sign-off remain separate work. `state/standalone-ready.json` records that final
verified sign-off; its absence is not evidence that the worker still uses an old
shared database. Never manufacture the marker.

Read [the handoff](HANDOFF.md) and [DEPLOYMENT.txt](../DEPLOYMENT.txt) before running
commands. Compose can contain staged settings ahead of the live deployment. In
particular, `1.2.3-efficient-schedule` started at December 6, 00:31:41.339 UTC,
after full absence probes of both profile sources and verification of all 135,428
cached canonical SHAs. The exact image passed 179 tests; 14 independent scheduler
tests passed. Recovery completed at 00:59:56.950 UTC: 510,813 successes, zero errors,
52 acknowledged pages. All 510,789 frozen target IDs resolved with original metadata
unchanged; all eight recount checks passed. Actual recovery added 135,428 MD5 and
one SHA256 email-only match, with no full-profile additions or regressions.
Unmatched totals are 73,819 for the fixed 469,910-HEM export cohort and 506,560 for
the frozen 3,121,952-HEM baseline. Including 2,354 new HEMs, the 01:00 live recount
has 506,938 unmatched (333,185 MD5 and 173,753 SHA256). After the verified snapshot
fence, the worker resumed at 01:03:04 UTC without the temporary graph-cache setting.
Verified lookup indexes and materialized views remain enabled; the completed-request
marker is retained. The fresh native snapshot completed remotely at 01:16:45.746709
UTC: 7,225 files, 4,505,171,784 bytes. Its independent remote-only two-table restore
through all 24 native chain members passed at 01:24:35 UTC, with row counts and
checksums matching the live tables. Full database restore rehearsal remains separate.
Post-resume checks around 01:10 UTC confirmed one worker, no graph-cache setting,
a caught-up checkpoint, five jobs exiting zero, an empty outbox and 707 replay
files with no pending ranges. The one-off upload writer subsequently exited zero;
the regular backup daemon resumed on `1.2.5-progress-throughput` at 01:17:31.278 UTC.
Reviewed Compose settings use four threads, 8,192-row blocks, a 16 GiB per-query
memory limit, a 4 MiB query-size limit and a 64 MiB HTTP response buffer for
bounded 10,000-row batches. Buffer comparison preserved exact response bytes;
injected mid-query errors still return HTTP 500 and fail closed.
Capture now runs `1.3.0-delivery` with the restored beacon browser template after the [receipt trial](DELIVERY_RECEIPTS.md). Bot guard runs `1.1.0-botguard2`. The
[lookup rollout record](LOOKUP_EXPANSION_2026-12-06.md) separates verified data,
activation and verified backfill outcomes.

## Ownership and services

| Service | Responsibility |
|---|---|
| clickhouse | Dedicated ClickHouse 26.1.2.11; capture, history, reference data, results |
| db-init | Idempotent local schema and scoped grants; exits after success |
| capture | Existing browser script and append-before-response HTTP collector |
| worker | Sole resolver writer; replay, bounded resolution/backfill, provider reports and monitoring |
| bot-guard | Hourly verification and conservative declared-automation blocking |
| reader-bridge | Inbound legacy reader compatibility through Docker DNS, with loopback-only publication |
| edge | Identity-only Caddy routing, response headers, rotating access logs |
| tunnel | Identity-owned outbound Cloudflare Tunnel; public TLS stays at Cloudflare |
| backup | Identity-only operational, JSONL, and native database backups to B2 |

No identity runtime service imports code, mounts files, or reads source tables
from LP_IP2Company. No identity worker uses host networking. The private bridge
and egress bridge are owned by this Compose project. Never recreate or delete
the other project's `rktad-backend` network as part of identity operations.

The operating system, physical disks, Docker daemon, external provider services,
Cloudflare account/zones, and B2 account remain platform infrastructure. This is
application, database, credential, and storage-directory isolation on one VPS;
it is not a separate hardware failure domain.

## Data flow and browser invariants

Cloudflare -> project tunnel -> project edge -> capture -> JSONL -> live/replay
inserts -> decoded correlation events -> worker -> identity_results_v1.

Only cdn.rktad.com and fortnum.leadpipe.com are accepted by capture. `/a.js` is
rejected. The identity browser script contains no form hooks. Preserve provider
endpoints/settings, UUID/u validation, country gating, pppid/run/browser
association, payload text, and original hash case. Derived lookup hashes may be
normalized; raw/organized/payload provider values remain as received.

The collector performs no graph lookup. The resolver is the only application
component that joins observed hashes to reference profiles, even though both
schemas now live in the project's dedicated ClickHouse server.

## Database ownership

`data/clickhouse` is the only live database directory. Reference datasets are
independent copies, not remote()/Distributed lookups or cross-project hardlinks.
They include the existing complete MD5 bridge, primary profile serving table,
flat profile table, company table, and verified cracked-email fallback. Source
DDL is retained in `deploy/reference-schema.sql`. These are point-in-time
reference copies; future source refreshes must be imported explicitly into this
database with validation. No hidden scheduled read from the old graph remains.

The December 6 verified lookup expansion adds
`pixel.identity_verified_md5_lookup_v1` and
`pixel.identity_verified_sha256_lookup_v1`, keyed by binary MD5 and SHA256
respectively. Both contain 20,013,581 reconciled logical edge rows and checksum
`14986490949527761300`. The correctly typed audit of 135,785 observed matching MD5s found zero
contradictory canonical mappings and retained 357 existing bridge matches unchanged. These are
verified lookup data. Worker activation is separately recorded above; these row
counts do not establish the number of recovered historical result rows.

`identity_verified_md5_from_cracked_v1` validates future inserts into the owned
`crack.cracked_final` copy by recomputing both hashes from normalized email.
`identity_verified_sha256_from_md5_v1` mirrors accepted edges into the SHA index.
Historical seed is explicit; there is no `POPULATE` and no runtime lookup against
another project's or the host's data. An interrupted insert can leave the indexes
out of sync, so resume missing rows and verify each index independently before
activation. Schema, seed, conflict handling and rollback are described in the
[lookup expansion guide](LOOKUP_EXPANSION_2026-12-06.md).

`pixel_identity` holds new capture tables plus local raw/payload/event archives.
The `_all` and `raw_history` views use only those local tables. Only identity-host
raw history and identity-tag payload history are imported from the old mixed
collector. Unrelated IP/form/company history stays in its original database.
Historical organized/status tables that are not dependencies of the identity
runtime are retained at their source; raw identity evidence is preserved locally.

`pixel` holds identity results, source registry, tenant mapping, and consumer
health. Existing result IDs, versions, successful matches, negative/error
results, provenance, and progress boundaries are retained.

## Private configuration

`python3 scripts/configure.py` prepares local configuration without rotating
existing credentials. It retains browser settings and redirects database URLs
to `http://clickhouse:8123`. Do not execute it against an old deployment unless
performing the documented cutover.

`secrets/credentials.json` contains the original four application credentials.
`standalone-admin.json` is a new local administration credential;
`standalone-accounts.json` contains dedicated reader and backup credentials.
`clickhouse-users.xml`, `admin-client.xml`, and `bootstrap.sql` are private
generated configuration. Runtime accounts have scoped rights; database admin
authentication is local to the ClickHouse network namespace.

`secrets/tunnel.token` authenticates only the identity tunnel. Its non-secret
configuration is in `deploy/tunnel.json`. The two existing proxied DNS records
point to that tunnel after cutover; provider/browser identifiers remain unchanged.

`secrets/b2.env` is restricted to the private identity bucket and `identity/`
prefix. `b2-provision.env` contains the separately retained management credential;
it is excluded from operational backups and is not loaded by backup jobs.
The backup service mounts explicit required project paths read-only. It does not
mount the whole project or expose this management file. Consult HANDOFF.md for
actual deployment state.
Do not print secrets, render `docker compose config` with interpolated secrets,
or pass passwords in command arguments. Use config files or HTTP auth headers.

## Operation

Only after verified cutover and final Compose reconciliation, or on a replacement
host after restoring secrets and required reference/history/result data:

```sh
python3 scripts/configure.py
docker compose up -d --build --wait
docker compose ps
docker compose logs --tail 30 worker
```

`db-init` provisions only the project's ClickHouse service. A schema-only fresh
database does not contain the multi-terabyte reference dataset. Restore it before
starting the worker. A missing production resolver checkpoint fails closed.

The worker retains five-minute replay,
incremental resolution and monitoring loops. Incremental work runs first; bounded
historical slices use the same resolver lane and yield while live lag exceeds ten
minutes. Replay and monitoring continue independently. Candidate pages are fully
received before lookup/write work, and page cursors advance only after acknowledged
results. One page can finish beyond its cooperative slice budget; query timeouts and
a persistent 15-minute failure cooldown bound repeated failures.

The 03:17 UTC daily safety sweep uses fixed observation windows and keyset pages;
an unfinished cycle resumes across midnight and records the day only after full
completion. Daily `--refresh-unmatched` retries misses and email-only results as
new local lookup rows become available, preserving already successful profiles,
reviewed bot exclusions, immutable result IDs and earliest observation metadata.

A separate requested recovery can scan existing `FINAL` results for an immutable
owned `(hem_type, hem)` target table. The enabled request is
`verified-lookups-20261206`, targeting `pixel.identity_lookup_recovery_20261206`.
Request state is `state/backfill-request-progress.json`; daily history uses
`state/backfill-progress.json`; scheduling/cooldown and `completed_request` live in
`state/backfill-schedule.json`. The existing incremental `state/progress.json`
remains untouched by historical backfill. A successful slice exit is not complete
recovery: verify the entire request's acknowledged completion, then recount results.
The production worker cutover is verified. Consult the rollout record for the
separate full historical request completion and actual recovery measurements.

For manual writes, stop the worker first. Read-only dry runs cannot advance the
production checkpoint:

```sh
docker compose stop worker
docker compose run --rm --no-deps worker node src/identity-enrich.mjs --since-minutes 30 --checkpoint /app/state/progress.json
docker compose up -d worker
```

Use `docker compose exec clickhouse clickhouse-client --config-file
/run/secrets/admin-client.xml` for private administration. The internal database
address is 172.30.88.5 as of November 20; no database port is exposed publicly.
The running endpoint and Compose definition both explicitly reserve this address.
The dedicated database currently has a live limit of **16 CPUs and 128 GiB RAM**,
applied without restart and persisted in Compose. These resource changes do not
imply a worker deployment.
External compatibility readers do not rely on it: the host bridge uses the fixed
loopback port described below.

## Downstream compatibility

The existing consumer is external to this project. Its old host endpoint can
retain a read-only Distributed-table compatibility bridge to this project's
results so an inaccessible external application does not lose service during
cutover. The old physical results are preserved under an archive name.

That bridge is an inbound consumer adapter, not an identity runtime dependency:
capture, replay, resolution, storage, and backups do not read or write the host
database. New readers can connect directly to this database with identity_reader
credentials from an authorized private network. Once the external consumer is
migrated, the old endpoint adapter can be retired without changing this stack.

The bridge's credential is private in `secrets/host-reader-bridge.xml`; its host
installation is `/etc/clickhouse-server/config.d/identity-pixel-compat.xml`.
Its destination is `127.0.0.1:19000`, served by Compose's `reader-bridge` service.
HAProxy resolves `clickhouse:9000` through Docker DNS and re-resolves after endpoint
changes. It starts safely while the database is unavailable and recovers when it
returns. The database stays on the internal network; only the proxy joins the
egress network so Docker can publish its host-only port. External consumers keep
using the existing Tailscale host endpoint and credentials. See
[reader bridge recovery](READER_BRIDGE.md) for validation and limitations.
Do not delete shared host tables, accounts, grants, or unrelated source datasets.

## Monitoring

The deployed worker retains `1.2.1-fast-health` behavior: it atomically replaces resolver health and scheduler
snapshots without fsync, so disposable monitoring updates do not stall work on
contended storage. Files remain private and readers never see partial JSON.
Incremental/history checkpoints, backfill scheduling and the publication outbox
still sync the file and directory. Those durable paths are unchanged.
The scheduler skips writes only for byte-identical JSON schedules. Every actual
activation, failure, cooldown change and completion still waits for durable fsync
before replacing in-memory state. The planned maintenance stop's exit-128 cooldown
was cleared only while stopped; its failure audit and acknowledged progress remain.

Capture health checks the listener socket. Worker health requires a live
scheduler, successful recent replay/resolution, and progress less than twenty
minutes behind. Provider quality and consumer failures remain separate visible
alerts in `state/monitor.json` and the job logs. A healthy container does not
certify provider yield, every result, or every downstream read.

Monitor samples are bounded evidence, not full backlog counts. Keep the existing
provider baselines and alert thresholds. The initial downstream scan-limit
incident predates migration and must not be hidden by resetting counters or
changing limits merely to obtain a healthy status.

## Backup and recovery

Bucket: `leadpipe-identity-pixel-production`, private, default SSE-B2 AES256.
The scoped service key has no bucket management or delete privileges. Existing
IP/company bucket contents and keys are untouched.

The backup service uploads operational source/configuration/secrets/checkpoints,
snapshot prefixes of raw request JSONL, and ClickHouse native database backups.
The first database backup is full; subsequent database backups reference the
previous complete native backup. Preserve every base in an incremental chain.
Remote completion manifests are uploaded only after all files are acknowledged
and their size/hash metadata is verified. Operational archives are downloaded
and SHA-256 checked on every successful run. A downloaded native backup probe
was restored into an isolated test database and compared by row count/checksum.
This probe is not a full production-data restore rehearsal.

Private `state/lookup-reference-20261206-extra-pairs.jsonl` retains the 67 verified
external email/hash pairs; `state/lookup-reference-20261206.json` retains their
reference/import metadata. Operational archives include these `state/` files.
Do not commit or print the private pairs. A completed native backup made after
lookup creation also includes its populated database tables; verify the selected
snapshot's actual contents rather than assuming an older snapshot includes them.
When restoring an older snapshot, recreate the reviewed schema/views, explicitly
seed verified owned source rows, replay the private additions with both hashes
rechecked, and reconcile MD5/SHA indexes before enabling registry/bridge changes.
Keep the immutable recovery target and backfill state coherent throughout restore.
The private `state/lookup-recovery-20261206-hashes.jsonl` snapshot contains all
135,429 target hash/type rows and is covered by operational backups. Follow the
[lookup restore and cache proof requirements](LOOKUP_EXPANSION_2026-12-06.md)
to verify its checksum/count and reload it. Optional negative cache schema/grants
are bootstrapped empty; empty or disabled cache uses normal graph lookups. Restore
cached negatives only with complete proof for the exact unchanged reference
generation. Graph imports/mutations/view changes require disabling and re-proving
that cache; there is no runtime physical-fingerprint guard. The verified proof,
before/after source fingerprints and negative-hash JSONL are retained privately in
`state/lookup-graph-cache-20261206/`, covered by operational backups. Keep graph
references frozen during this request and remove the cache environment setting
after completion; disable it immediately on any source change.
Bootstrap includes lookup schema/registry registration and the private bootstrap
configuration preserves new SELECT grants, but it does not recreate the recovery
cohort. Before starting a restored worker with the target request configured,
restore/load and validate its exact **nonempty** `identity_lookup_recovery_20261206`
table and expected coverage. Creating an empty placeholder would cause an empty
scan to look completed and must not substitute for restoring the recovery target.

Database backup starts only when `state/dataset-ready.json` contains the boolean
`verified: true`, after data migration verification. A missing, malformed or
unverified marker blocks database backup. Final `standalone-ready.json` sign-off
is separate; requiring it to start the first backup would create a circular
dependency. Operational and raw backups can run while migration is unfinished.
The backup image sets code ownership/read permissions explicitly for UID 1000,
independent of the source checkout's file permissions. Readiness guard tests run
inside that actual image, without network access or production mounts:

```sh
docker run --rm --network none --read-only --memory 512m \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -v "$PWD/test:/app/test:ro" -e IDENTITY_BACKUP_MODULE=/app/backup.py \
  --entrypoint python3 identity-pixel/backup:1.1.0-cutover1 \
  -m unittest discover -s /app/test -p test_backup_readiness.py
```

`state/backup/` records
native progress, per-file remote acknowledgements, and completed backups. An
incomplete upload resumes after restart. The live backup image is
`identity-pixel/backup:1.2.5-progress-throughput` (December 6 update; 25 exact-image tests passed). Sixteen file uploads
run concurrently, with the SDK multipart pool also capped at sixteen. Large files
start first so hashing/multipart transfer overlaps the small-file queue. A single
coordinator durably persists acknowledgements every 256 files or 30 seconds and drains
in-flight uploads on stop/error. A crash may repeat the last uncommitted batch;
native metadata and the completion manifest are still uploaded last. Per-file
acknowledgements validate B2's returned file name, size and SHA256 metadata; the
pinned SDK also verifies upload checksums. Redundant HEAD calls for every data
file are avoided, while publication metadata receives a separate read-back.
File format, remote keys and existing incremental lineage are unchanged. The service has an
eight-CPU budget and a 4 GiB memory limit.
`BACKUP_PROGRESS_BATCH_FILES` defaults to 256 (valid 1–4,096), and
`BACKUP_PROGRESS_INTERVAL_SECONDS` defaults to 30 (valid 1–300). The bounded upload
queue refills before durable commits; the next interval starts after commit/health
publication returns. Only health snapshots omit fsync. Active upload maps, manifests,
success markers and the final acknowledgement commit stay durable. A crash may
repeat the uncommitted batch plus bounded in-flight completions; metadata and the
completion manifest still publish last.

Operational/raw coverage is checked hourly between database jobs. Database jobs
are due 24 hours after the previous snapshot **started**, rather than 24 hours
after a lengthy upload finishes. Active uploads resume first-class; a restart
reuses operational/raw coverage less than one hour old. Health checks require a
recent heartbeat, operational completion within 26 hours and both database snapshot
and completion ages within 36 hours. Due/resumable database work precedes cleanup,
so a cleanup verification failure cannot block the next due backup. A healthy daemon still does not establish a successful full
restore or destination application delivery.

Guarded local retention runs in the sole backup writer. Its logs and native-backup
mounts are writable; the management credential remains unmounted. Raw journals
older than seven days are removed only if their full size/inode/device matches
the replay checkpoint, there are no pending ranges, the local SHA256 matches the
saved raw manifest, and B2 still reports the expected compressed size/hash.
Verification runs in a bounded thread pool and verified deletion intents are
durably recorded in batches before unlinking. The newest raw journal, checkpoints,
DLQs and unmatched/unverified files are preserved. Replay checkpoint entries are
not reset or discarded. Restore older database snapshots by downloading the
needed archived journals, including journals no longer retained locally.

Only terminal failed/cancelled native snapshots older than seven days can be
removed, after checking active/completed manifests and native base references.
**Completed native snapshots, all required incremental bases and remote objects
are never automatically deleted.** Worker diagnostic logs rotate at 64 MiB;
rotated copies expire after 30 days. Edge access logs already rotate at 250 MB
with 20 retained files; ClickHouse query/part logs retain their existing 14-day TTL.
No shared database, other project's logs, or Docker-wide prune is involved.

`state/backup/retention-last.json` reports the latest pass;
`retention-audit.jsonl` records deletion intents (an interrupted intent may leave
the local file present). `retention` previews eligible files and
`retention-apply` performs verification/removal. These modes take the same writer
lock as the daemon: never run a second writer or bypass the lock. Remote lifecycle
pruning and full-chain rotation require a separate verified restore plan.

To recover on a replacement host:

1. Restore the operational archive to a private project directory; restore the
   scoped B2 key from secure custody if that archive is not yet accessible.
2. Start only ClickHouse. Download every native full/incremental directory in
   the selected completed manifest chain into `data/clickhouse/backups` with
   its original name. Verify each file's size and SHA-256.
3. Restore reference, capture/archive, and result databases before enabling the
   worker. Never restore old results over newer acknowledged work.
4. Apply local schema/grants. Use the progress checkpoint embedded BEFORE the
   database snapshot, not an unchecked newer operational checkpoint.
   Restore `backfill-progress.json`, `backfill-request-progress.json` and
   `backfill-schedule.json` from the operational archive created **before** that
   selected snapshot. The native manifest embeds incremental/ingestion progress;
   these additional state files come from the matching operational archive.
   Never restore a later cursor or `completed_request` against an older database
   missing its acknowledged results. Verify timestamps and request/target state
   before starting the sole worker.
5. Restore raw JSONL and replay it; retain unresolved byte ranges and incomplete
   tails. Reconcile observations/results before moving a reconstructed cursor.
6. Restore tunnel configuration/DNS, start edge/capture, then worker and backup.
   Verify public HTTP capture, new result acknowledgement, backlog, and consumers.

Fresh native snapshot `20261206T010202Z` was created and consistency-verified after
the lookup recovery/recount, while the worker was paused. It contains 7,225 native
files and approximately 4.505 GB. The worker resumed after the verified snapshot
fence. Upload resumed at 01:08:54 UTC using the new backup image and the existing
acknowledged upload map, then completed at 01:16:45.746709 UTC: 7 minutes 51 seconds
including finalization. This resumed transfer is not a fresh-job benchmark. Remote
completion and the isolated remote-only 24-member-chain restore probe are verified.
The probe downloaded 54 objects / 553,422,403 bytes. The restored registry had
5 rows (checksum `15231718597169388120`), and the canary had 2 rows (checksum
`15963445422772524825`), both matching live. The isolated database was removed.
Both lookup indexes' metadata/data entries were present; this does not establish a
full-index or full-database restore. The successful retry included five one-byte
cross-table deduplication dependencies omitted by the first selective download.
Receipt: `migration/lookup-backup-restore-20261206/lookup-restore-20261206T011733Z-7d7168d6/retry-28ee7f98/summary.json`.
Use the **01:01:54 UTC operational archive** for checkpoints paired with this native
snapshot; later operational archives may capture new docs but must not replace
that older recovery state against the same snapshot. Do not assume these recovered
results are present in an older native snapshot.

## Migration evidence and rollback

`migration/` is private: original configuration, independent-copy manifests,
logical row fingerprints, cutover watermarks, and validation results. Existing
shared databases and reference sources remain preserved. Old deployment files
are evidence only; do not copy an old progress snapshot over newer work.

Rollback must first stop the new writer and reconcile every post-cutover JSONL
record and result into the chosen destination. Merely switching DNS/environment
back would strand new results. Preserve both sides until reconciliation succeeds.
Keep the reader bridge pointed at the authoritative result store throughout.

Reference procedures: [ClickHouse partition snapshot/attach](https://clickhouse.com/docs/sql-reference/statements/alter/partition),
[native backup/restore](https://clickhouse.com/docs/operations/backup),
[Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/configuration/), and
[Backblaze bucket creation](https://www.backblaze.com/apidocs/b2-create-bucket).

## Native backup timeout and retry recovery

The dedicated backup account has a 24-hour native snapshot execution budget.
Native backup reads are capped at 128 MiB/s using the dedicated account
profile so initial full copies cannot freely compete with live profile reads.
Other application accounts retain their 120-second bound. The pinned ClickHouse
version inherits the account profile for background ASYNC work; changing only a
backup statement setting is not a reliable fix for the observed timeout.
Provisioning preserves this separate backup profile.

A terminal native failure is archived as `database-abandoned-*.json` and
`database-failure-*.json`; partial native files remain untouched. The daemon then
creates a fresh ID and captures fresh older resolver and ingest checkpoints on
its next retry. A missing/unknown native status preserves the active job and
fails closed rather than starting a duplicate. Never manually remove active
state while a snapshot is running.

Operational archives include `logs/ingest-checkpoint.json`; database manifests
also embed the ingest checkpoint taken before the native snapshot. Restore both
older checkpoints from the selected chain, replay raw JSONL and pending ranges,
then resume the resolver. A later operational archive alone is not a safe source
of replay offsets for an older database. Keep original data until the complete
remote database manifest and restore validation are confirmed.

## Verified publication snapshots

New native jobs record the maximum results, feed and commit versions before
entry collection and compare them after copying begins. The durable publisher
outbox must also be empty at both checks. A changed version or in-flight
publication rejects that snapshot and prevents all file/manifest uploads; its
exact query is cancelled, partial files are preserved and a later retry uses
a fresh job and older replay checkpoints. Unknown/missing native status still
fails closed. Verified uploads resume without rechecking against newer live
publications, because the frozen snapshot is already established.

The initial job started at 00:14 UTC was established while the worker was
explicitly paused. Its private verified quiescence proof is attached to the
active job before upgrading backup code, so its file-copy work is retained.
That already-running job retains its original six-hour limit; future attempts
use the separate 24-hour backup account bound and 128 MiB/s cap. Full remote
completion must still be checked independently of container health.
