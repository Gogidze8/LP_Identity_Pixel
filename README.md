# Identity pixel

Browser identity collection, durable replay, profile resolution, and monitoring.

**Migration is in progress.** The dedicated ClickHouse is running, but production
capture and worker still use the old databases. `compose.yaml` and private env
files are staged changes; do not run an unrestricted `docker compose up` yet.
Read the handoff before restarting or deploying anything.

## Start here

| Document | What it explains |
|---|---|
| [Agent instructions](AGENTS.md) | Ownership, invariants, and operational guardrails |
| [Deployment runbook](DEPLOYMENT.txt) | Current live state and safe inspection commands |
| [Agent handoff](docs/HANDOFF.md) | Exact images, ClickHouse details, migration evidence, unfinished work |
| [Standalone architecture and recovery](docs/STANDALONE.md) | Intended final topology, credentials, backups, and recovery |
| [Change-feed operation and rollback](docs/CHANGE_FEED.md) | Indexed publication, unchanged-result suppression, verified bootstrap, tests, monitoring and recovery; activation remains opt-in |
| [Compose definition](compose.yaml) | Service definitions, image digests, mounts, networks, and limits |

## Images and database

Capture and worker share our locally built **`identity-pixel/app:1.0.0`** image
([Dockerfile](Dockerfile)), based on Node 22.22.0 Alpine. Backup has its own
**`identity-pixel/backup:1.0.0`** image ([Dockerfile.backup](Dockerfile.backup)),
based on Python 3.12 Alpine with b2sdk 2.10.2. Images are built locally; no image
registry publication has been performed. Current source has changes beyond the
running app image: build and validate a new version during cutover.

ClickHouse uses the official **`clickhouse/clickhouse-server:26.1.2.11-alpine`**
image pinned by digest in Compose; it is not a custom database image.
The owned container is `identity-pixel-clickhouse`, with data in
`./data/clickhouse`, internal HTTP `http://clickhouse:8123`, native port `9000`,
and private address `172.30.88.2`. No database port is published publicly.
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

The intended standalone services are ClickHouse, schema initialization, capture,
worker, Caddy ingress, optional Cloudflare Tunnel, and B2 backup. The new tunnel
is running but has not received the public DNS cutover. The private B2 bucket is
`leadpipe-identity-pixel-production`; operational and raw backups exist, but a
full production database backup has not completed.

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
