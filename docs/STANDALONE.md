# Standalone identity deployment

This document describes the dedicated Compose deployment prepared November 10,
2026. `state/standalone-ready.json` records verified production cutover; its
absence means migration is still in progress. Do not infer completion from an
empty database successfully starting.

**Target architecture, not current production state.** Read [the handoff](HANDOFF.md)
and [DEPLOYMENT.txt](../DEPLOYMENT.txt) before running commands. Capture/worker still
use the old databases; copies and cutover are unfinished. The statements below
about complete independence describe the intended state after verified cutover.

## Ownership and services

| Service | Responsibility |
|---|---|
| clickhouse | Dedicated ClickHouse 26.1.2.11; capture, history, reference data, results |
| db-init | Idempotent local schema and scoped grants; exits after success |
| capture | Existing browser script and append-before-response HTTP collector |
| worker | Replay, resolution/backfill, provider reports, operational monitoring |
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

The worker retains five-minute independent replay, resolution, and monitoring
loops. Backfill is due at 03:17 UTC and serializes with incremental resolution.
Replay and monitoring continue during backfill. Successful days are persisted;
failed backfills retry. Completed windows require acknowledged results.

For manual writes, stop the worker first. Read-only dry runs cannot advance the
production checkpoint:

```sh
docker compose stop worker
docker compose run --rm --no-deps worker node src/identity-enrich.mjs --since-minutes 30 --checkpoint /app/state/progress.json
docker compose up -d worker
```

Use `docker compose exec clickhouse clickhouse-client --config-file
/run/secrets/admin-client.xml` for private administration. The internal database
address is 172.30.88.2; no database port is exposed publicly.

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
Do not delete shared host tables, accounts, grants, or unrelated source datasets.

## Monitoring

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
incomplete upload resumes after restart. Local snapshots are retained as native
incremental bases. No automatic destructive retention is configured; monitor
disk growth and design pruning around complete, verified remote base chains.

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
5. Restore raw JSONL and replay it; retain unresolved byte ranges and incomplete
   tails. Reconcile observations/results before moving a reconstructed cursor.
6. Restore tunnel configuration/DNS, start edge/capture, then worker and backup.
   Verify public HTTP capture, new result acknowledgement, backlog, and consumers.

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
