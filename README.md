# Identity pixel

Browser identity collection, durable replay, profile resolution, and monitoring.

**Runtime cutover is live.** Public capture continues through the
owned capture against the dedicated ClickHouse. The original shared data is
preserved. All 9,081,192 baseline results and the ordered feed were verified;
the compatibility reader has switched and all buffered bytes were replayed.
The December 6 bounded recovery completed with 510,813 successes and zero errors;
the resolver is caught up and **all eight services were healthy at 01:17:59 UTC**.
The earlier backfill timeout/scheduling defect is fixed. External consumer polling
and provider yield remain separately unverified; local health does not prove their
outcomes. Full restore rehearsal and final standalone sign-off remain separate
work; dated records describe the completed remote backup and restore checks.
Do not run an unrestricted `docker compose up` or start a second resolver.
Read the handoff and dated cutover record before operating services.

## Start here

| Document | What it explains |
|---|---|
| [Agent instructions](AGENTS.md) | Ownership, invariants, and operational guardrails |
| [Deployment runbook](DEPLOYMENT.txt) | Current live state and safe inspection commands |
| [Agent handoff](docs/HANDOFF.md) | Exact images, ClickHouse details, migration evidence, unfinished work |
| [Bot protection](docs/BOT_PROTECTION.md) | Continuous blocking, hourly verification, conservative signatures and limitations |
| [Reader bridge recovery](docs/READER_BRIDGE.md) | Stable external-reader endpoint, automatic Docker DNS recovery, health checks and restart verification |
| [December 6 lookup expansion](docs/LOOKUP_EXPANSION_2026-12-06.md) | Live verified-lookup worker, MD5/SHA256 indexes, completed recovery, verified gains, remaining unmatched hashes and rollback |
| [Result lookup tables](docs/RESULT_LOOKUPS.md) | Page and person lookup tables for consumers of identity results, how to query them and their stale-row caveat |
| [Adding verified emails](docs/ADDING_VERIFIED_EMAILS.md) | How to import more hash-to-email pairs so more visitors are identified, and what happens afterwards |
| [December 5 backup improvements](docs/BACKUP_IMPROVEMENTS_2026-12-05.md) | Live upload performance, guarded retention, completed backup and remote-chain restore verification |
| [December 5 provider review](docs/PROVIDER_REVIEW_2026-12-05.md) | Since-deployment provider yields, profile disagreements, reproduced site-policy failures and historical resolver errors |
| [November 10 cutover and recovery](docs/CUTOVER_2026-11-10.md) | Verified data, tested images, current activation boundary and safe recovery |
| [Standalone architecture and recovery](docs/STANDALONE.md) | Intended final topology, credentials, backups, and recovery |
| [Change-feed operation and rollback](docs/CHANGE_FEED.md) | Indexed publication, unchanged-result suppression, verified bootstrap, tests, monitoring and recovery; activation remains opt-in |
| [Compose definition](compose.yaml) | Service definitions, image digests, mounts, networks, and limits |

## Images and database

Capture uses **identity-pixel/app:1.3.0-delivery** with the restored beacon browser template after the [delivery receipt trial](docs/DELIVERY_RECEIPTS.md).
The hourly bot guard runs **identity-pixel/app:1.1.0-botguard2**. The sole worker runs
**`identity-pixel/app:1.2.6-publication-alert`** (1.2.3-efficient-schedule plus the unchanged-result comparison fix and a publication-surge alert), started **December 8, 22:46 UTC**; see DEPLOYMENT.txt.
The 1.2.3 base image passed **179 tests**, plus **14 independent scheduler tests**.
Recovery completed at **December 6, 00:59:56.950 UTC**: **510,813 successful results,
zero errors**. It recovered **135,428 MD5 + 1 SHA256 hashes**, all email-only;
existing profiles and original session metadata were preserved. The fixed export
cohort now has **73,819 unmatched**; the frozen all-time baseline has **506,560**.
Including new traffic, the 01:00 recount has **506,938 unmatched**: **333,185 MD5 +
173,753 SHA256**. All eight independent recount checks passed.

The fresh native backup completed remotely at **01:16:45 UTC**: **7,225 files,
4,505,171,784 bytes**. An independent remote-only restore of two tables through
all **24 backup-chain members passed**, including row-count/checksum comparisons. The worker resumed at **01:03:04 UTC without the temporary
graph cache**; verified lookup indexes, live views and the completed-request marker
remain enabled/preserved. Live checks around 01:10 UTC confirmed the worker caught
up, no resolution errors, an empty publication outbox and no pending replay ranges.
See the
[deployment record](DEPLOYMENT.txt) and [lookup rollout](docs/LOOKUP_EXPANSION_2026-12-06.md)
for exact populations, restore requirements and current service state.

Backup has its own **`identity-pixel/backup:1.2.5-progress-throughput`** image
([Dockerfile.backup](Dockerfile.backup)), based on Python 3.12 Alpine with b2sdk
2.10.2. Its exact image passed **25 backup tests**. Sixteen workers upload files;
durable progress commits every 256 acknowledgements or 30 seconds, with a final
commit before metadata/completion publication. Health reports use private atomic
replacement without fsync. Images are built locally; no registry publication has
been performed. The regular backup daemon resumed on this image after the
successful one-off upload; the resumed upload took 7 minutes 51 seconds, including
finalization, rather than representing a fresh-job benchmark.

ClickHouse uses the official **`clickhouse/clickhouse-server:26.1.2.11-alpine`**
image pinned by digest in Compose; it is not a custom database image.
The owned container is `identity-pixel-clickhouse`, with data in
`./data/clickhouse`, internal HTTP `http://clickhouse:8123`, native port `9000`,
and static private address `172.30.88.5`. Its live limits are **16 CPUs / 128 GiB**;
they were updated without a database restart. No database port is published publicly.
The host compatibility reader connects to `127.0.0.1:19000` through the owned
HAProxy reader bridge, which follows Docker DNS rather than a container IP.
See the [handoff inventory](docs/HANDOFF.md#clickhouse) for schemas, source
copies, credentials, resource limits, and administration.

## Scope and data flow

The browser contract remains release 1.0.7: `cdn.rktad.com` and
`fortnum.leadpipe.com`, three provider legs (`li`, `fxf`, `td`), UUID `i`, opaque
`u`, page `pppid`, execution `run`, and first-party browser `b`.

HTTP capture appends raw JSONL and inserts capture rows; replay repairs missing
inserts; the worker resolves observed hashes against profile data and writes
versioned identity results. It also runs provider and consumer monitoring.
IP/company/form/partner functionality belongs to `/projects/LP_IP2Company`.

The deployed resolver uses owned, verified MD5 and SHA256 lookup indexes.
Both indexes contain 20,013,581 reconciled edge rows; local reference inserts feed
materialized views automatically after an explicit historical seed. The 67 imported
pairs also have a private `state/` snapshot included by operational backups. The
worker keeps one resolver writer, runs incremental work before bounded
historical slices, and preserves the daily 03:17 UTC safety sweep and durable
checkpoints. The rollout document records completed recovery and separates verified
fixed-cohort gains from new live traffic.

The intended standalone services are ClickHouse, schema initialization, capture,
worker, hourly bot guard, Caddy ingress, optional Cloudflare Tunnel, B2 backup,
and the inbound reader bridge. The own tunnel
and edge currently route both public identity hosts to the owned capture.
The private B2 bucket is `leadpipe-identity-pixel-production`; fresh operational
and raw backups succeeded, including operational download/checksum verification.
Completed native full/incremental backups exist. The December 5 backup update
adds bounded parallel uploads, batched resumable acknowledgements, daily cadence
from snapshot start, freshness checks and guarded cleanup of verified old raw
journals and unreferenced failed snapshots. Completed native bases and remote
objects remain preserved. Quiet-publication snapshot checks remain enabled.
See the deployment record for the current upload and restore-test status and
the standalone guide for retention and recovery details.

## Repository map

- `src/`: HTTP/browser behavior, ingest/replay, resolver, and checkpoint logic.
- `scripts/`: scheduler, monitoring, provisioning, migration, backup, and checks.
- `deploy/`: SQL schema/grants, ClickHouse configuration, ingress configuration.
- `test/`: automated behavior and resolver tests.
- `docs/`: architecture, handoff, recovery, and marked historical notes.
- Private runtime paths: `secrets/`, `data/`, `logs/`, `state/`, `migration/`.

Do not commit private runtime paths, audit exports, or backups. Never print
credentials. Do not run another resolver writer beside the worker or reset its
checkpoint. `state/standalone-ready.json` must only be created after verified
cutover; an empty database starting successfully is not migration completion.
