# Verified HEM lookup expansion and resumable backfills

## Activation status

**Historical recovery completed at 2026-12-06T00:59:56.950Z: 510,813 successful
results, zero errors, 52 acknowledged pages.** The independent recount passed all
eight checks: all 510,789 frozen target result IDs are present and resolved, their
original timestamps/custom parameters are unchanged, and no frozen hash regressed.
The deployed image is `1.2.3-efficient-schedule` (179 image tests and 14 independent
scheduler tests passed). The worker resumed at **01:03:04 UTC without the temporary
graph-cache setting**, after the fresh native snapshot was consistency-verified.
The target completion marker is retained; verified lookup indexes and live views
remain enabled for new traffic. Native backup completed remotely at **01:16:45.746709 UTC**; its independent
remote-only, two-table restore through all 24 chain members passed at **01:24:35 UTC**.
Full database restore rehearsal remains separate work.

The earlier controlled canary passed 4/4 results with independently verified
hashes, original metadata preserved, acknowledged publication and an empty outbox.

Read the latest [deployment record](../DEPLOYMENT.txt) and
[handoff](HANDOFF.md) before operations; those records must be updated after actual
activation and verification.

| Item | Verified state at this checkpoint |
|---|---|
| Worker image at recovery completion | `identity-pixel/app:1.2.3-efficient-schedule`, started `2026-12-06T00:31:41.339Z` |
| Unchanged capture and bot guard | `identity-pixel/app:1.1.0-botguard2` |
| Exact deployed worker image ID | `sha256:aa7a624fb136f4f49cd2781f7d0d3bcf82783dd14be60ce487ea3534d28ad9db` |
| Exact deployed image tests | 179 passed; 14 independent scheduler tests also passed |
| Dedicated ClickHouse resources | 16 CPUs / 128 GiB, applied live without restart and persisted in Compose; previously 8 CPUs / 72 GiB |
| Verified local source seed | 20,013,514 eligible `crack.cracked_final` edge rows |
| Independently imported additions | 67 verified email/hash pairs, copied into the owned database |
| MD5 lookup | 20,013,581 logical rows; row count/checksum reconciled to source plus imported additions |
| SHA256 mirror | Reconciled: 20,013,581 logical rows and checksum `14986490949527761300`, matching the MD5 index |
| Recovery lookup coverage | All 135,428 target MD5s and the 1 target SHA256 are covered |
| Correctly typed bridge-conflict audit | Of 135,785 observed MD5s with verified lookup pairs: 135,428 absent from the old bridge, 357 unchanged existing matches, zero conflicts |
| Recovery target | 135,429 hash/type rows staged in `pixel.identity_lookup_recovery_20261206` |
| Canary target | 2 rows staged separately in `pixel.identity_lookup_canary_20261206` |
| Resolver grants | New lookup and target-table read grants verified |
| Production worker configuration | Worker-only targeted-cache deployment verified; cursor/state preserved |
| Verified source/reference revision | `f602d2ea17181bd4a0209449f017d1e0704d3c423a52907f6140fa6661834afd` |
| Controlled canary | 4/4 results passed; metadata preserved, feed acknowledged, outbox empty |
| Historical recovery backfill | Complete `2026-12-06T00:59:56.950Z`: 510,813 successes, zero errors, 52 pages; all eight independent recount checks passed |

The host has roughly 1 TiB RAM; no host-wide virtual-memory setting was changed.
The database resource changes required no restart; the later worker deployment
was a separate controlled action. Original graph,
reference, capture and result data remain preserved. No standalone-ready marker
was created by this work.

## Problem and resulting design

The resolver previously mapped MD5 through `NETNEW.md5_to_sha256` before using its
SHA256-indexed sources. The owned `crack.cracked_final` fallback contained verified
emails and both hash forms, but its registered lookup was SHA256-only. A valid
MD5 missing from the old bridge could therefore be marked `not_found` even when
its exact email/hash pair was already stored locally. The random sample review
verified this failure by independently recomputing both hashes from the stored
normalized email.

The deployed worker uses two independent, indexed tables inside this
project's dedicated ClickHouse:

| Object | Purpose and key |
|---|---|
| `pixel.identity_verified_md5_lookup_v1` | Verified `(md5_bin, sha_bin, email)` edges; `ReplacingMergeTree` ordered by that tuple, with MD5 first |
| `pixel.identity_verified_sha256_lookup_v1` | The same verified edges ordered by `(sha_bin, md5_bin, email)`, with SHA256 first |
| `pixel.identity_verified_md5_from_cracked_v1` | Materialized view accepting verified future inserts from the owned `crack.cracked_final` copy |
| `pixel.identity_verified_sha256_from_md5_v1` | Materialized view mirroring accepted MD5-index inserts into the SHA256 index |

Binary MD5 keys use `FixedString(16)` and SHA256 keys use `FixedString(32)`.
Both tables use index granularity 1,024. The table ordering provides bounded key
lookups instead of repeatedly scanning a hash column that is not its leading
index. Repeated identical seed rows converge under replacement; readers also
handle duplicate identical edges safely.

An accepted seed/source row must have `hash_verified=1`, valid hexadecimal hash
lengths, a normalized email containing `@`, and exact recomputed MD5 **and** SHA256
matches. Normalization is the reference email's trimmed lowercase form. This does
not change captured hashes, browser cookies, provider identifiers, UUID validation,
geo gating, `pppid`/run association, or browser/provider JavaScript.

Future inserts into the **owned local reference copy** flow through both views.
Historic rows are seeded explicitly; the schema does not use `POPULATE`. Views do
not automatically reproduce arbitrary updates/deletions or historic rows present
before view creation. Independently importing another source still requires the
same verification and reconciliation. There is no new runtime dependency on the
original host database or another project.

The resolver unions the original MD5 bridge with the new verified MD5 edges when
`IDENTITY_EXTRA_MD5_BRIDGE_TABLE` is enabled. Identical edges are deduplicated.
Multiple distinct canonical SHA256 values remain an explicit
`ambiguous_md5_bridge` error; the new table does not override the original bridge.
The registered direct-MD5 and direct-SHA256 fallbacks also verify email hashes at
lookup time and reject conflicting verified emails as `ambiguous_fallback_hash`.
Source priority only resolves ties when sources agree.

A verified email match is not automatically a profile match or proof of the
visitor's identity. A canonical hash may reach an existing full profile; otherwise
fallback enrichment can remain email-only, with `profile_pid_all` absent. The
existing full-profile success rows are preserved by targeted recovery.

## Seed and verification requirements

Relevant repository files:

- [Lookup tables and materialized views](../deploy/identity-verified-md5.sql)
- [Explicit repeat-safe historical seed](../deploy/identity-verified-md5-seed.sql)
- [Registry activation](../deploy/identity-verified-md5-source.sql)
- [Resolver grants](../deploy/grants.sql)
- [Isolated ClickHouse schema test](../scripts/test_verified_md5_lookup.py)

The initial production seed was interrupted at its 300-second execution limit.
The missing-row resume completed in approximately 254 seconds. The MD5 lookup
then matched the source-plus-additions count and checksum. Separately verifying
the SHA256 mirror found a missing 1,048,576-row block. The missing block has now
been reconciled, and both indexes independently match at 20,013,581 logical rows
and checksum `14986490949527761300`. A successful source/base-table write
must not be treated as proof that an interrupted dependent view received every
row. Validate the MD5 and SHA256 indexes independently before activation.

The completed MD5 check recorded 20,013,581 rows and checksum
`14986490949527761300`, combining source checksum `11962427931534644635` and the
67 imported pairs' checksum `7636313653433607183` with the same aggregate/checksum
method. These checks cover logical edge rows, not a count of unique people.
The SHA256 mirror has the same verified count/checksum. The corrected conflict
audit of 135,785 observed MD5s with verified pairs found no contradictory mappings:
135,428 were absent from the old bridge, while 110 existing email-only and 247
existing profile matches retained the same canonical SHA256 (357 unchanged in
total). This is an observed-input audit, not a claim that every possible MD5 in
the entire reference corpus has been compared. The controlled canary subsequently
passed, and the worker deployment is live.
Historical recovery completion remains a separate verification step.

Binary membership checks require particular care. For subquery membership, cast
`unhex(hem)` explicitly to `FixedString(16)` for MD5 or `FixedString(32)` for SHA256.
An earlier audit used a mismatched subquery type and missed 551 MD5 keys ending in
zero bytes. The runtime constant `IN (unhex('…'))` predicate was independently
verified with a trailing-zero MD5. The corrected audit has completed with matching
binary types and verified all 135,428 target MD5 keys; the separate SHA256 target
is covered as well. The original incorrectly typed audit is superseded.

## Historical recovery without blocking fresh work

The old daily job streamed all historical candidates while pausing that stream
for enrichment and writes. ClickHouse socket writes timed out, and the same
resolver lane delayed fresh incremental work while retrying the long history job.
The new implementation uses bounded, resumable pages and separate historical
checkpoints:

- [Backfill state machine](../src/identity-backfill.mjs) records a cursor only after
  every page candidate has an acknowledged result or an acknowledged existing
  result. Lost acknowledgements, malformed pages and interrupted source responses
  retain the previous cursor for safe retry.
- The entire bounded candidate response is consumed before lookup/write work.
  Page limits and strictly increasing candidate keys are validated, and each key
  must equal the recomputed immutable source-result ID.
- [The worker](../scripts/worker.mjs) runs incremental enrichment before historical
  slices, waits for incremental lag to be within ten minutes, and interleaves
  history work within the existing five-minute cadence. Replay and monitoring
  retain their independent five-minute loops. There is one resolver writer.
- The daily 03:17 UTC safety sweep remains observation-based, using fixed time
  windows and keyset pages. An unfinished cycle resumes across midnight. A daily
  completion day is saved only when its whole cycle is acknowledged.
- A requested expansion backfill reads current `FINAL` result versions by
  `source_result_id`, optionally restricted to an immutable owned table of
  `(hem_type, hem)`. This recovers every eligible historical result ID for known
  recoverable hashes without repeatedly resolving unrelated misses.
- Both requested recovery and daily history retry misses and email-only results
  using `--refresh-unmatched`; existing successful full-profile rows are skipped.
  Reviewed bot exclusions, including OAI and HeadlessChrome signatures, apply to
  both source modes. Unknown/null user agents are not asserted to be bots.
- Re-resolution preserves the earliest known observation timestamp and its
  associated custom parameters. Bounded observation grouping canonicalizes UUID
  spelling consistently with the existing result-ID calculation; raw capture is
  unchanged.
- Failed slices retain progress and a persistent 15-minute retry cooldown. Known
  semantic error results remain visible as `error_results`, even when their writes
  have been acknowledged. Corrupt state fails closed instead of resetting it.

`--max-seconds` is a cooperative budget checked between acknowledged pages, not a
hard kill in the middle of a result batch. Candidate queries have their own bounded
execution timeout. A slow final page may extend a slice; it must finish or fail
without manufacturing a cursor advance.

### Reviewed worker settings

These settings were used for the completed recovery. The graph-miss cache setting
was temporary and has been removed from the resumed worker after completion:

```text
IDENTITY_EXTRA_MD5_BRIDGE_TABLE=pixel.identity_verified_md5_lookup_v1
IDENTITY_BATCH_SIZE=10000
IDENTITY_BACKFILL_PAGE_SIZE=10000
IDENTITY_BACKFILL_REQUEST=verified-lookups-20261206
IDENTITY_BACKFILL_REQUEST_SOURCE=results
IDENTITY_BACKFILL_REQUEST_HASH_TABLE=pixel.identity_lookup_recovery_20261206
IDENTITY_BACKFILL_GRAPH_MISS_TABLE=pixel.identity_backfill_graph_misses_20261206
```

The source and resolver HTTP URLs remain on `http://clickhouse:8123`, with
`max_query_size=4194304`. The resolver URL sets `max_threads=4`,
`max_block_size=8192`, `max_memory_usage=17179869184` (16 GiB per query) and
`buffer_size=67108864` (64 MiB response buffer). The larger response buffer avoids
HTTP response spills that recorded 4.6–5.9 seconds of disk I/O. Alternating ABBA
comparisons returned identical response bytes, and an intentionally injected
mid-query error still returned HTTP 500 and failed closed. `wait_end_of_query=1`
remains enabled; the buffer change does not acknowledge incomplete results.
The first 5,000-result page's flat lookup took 90.566 seconds and peaked at
3.98 GB; the primary lookup took 59.362 seconds and 1.70 GB with two threads.
Four threads and 10,000-row batches require additional memory headroom. Two
parallel graph queries are bounded to 32 GiB combined, within the server's
64 GiB cap and the container's 128 GiB limit. Two 10,000-row pages subsequently
completed successfully; no final full-recovery throughput claim is made. Historical work remains gated on incremental
freshness. Authentication stays private, outside command arguments, Git and logs.

The deployed worker retains `1.2.1-fast-health`'s `atomicObservation` only for resolver health publication
and `state/scheduler.json`. These replaceable snapshots retain private permissions,
complete-file atomic rename and temporary-file cleanup without fsync. This avoids
observed long monitoring-write stalls on contended storage. Startup health publication
now takes less than one second, versus approximately 12 seconds per write before
the change; this is not yet a full recovery-throughput measurement. Power loss may discard
a monitoring snapshot; incremental/history checkpoints, backfill scheduling and
the durable publication outbox continue using unchanged `atomicState` file and
directory syncs. Tests check both atomic visibility and the separate sync behavior.

`1.2.3-efficient-schedule` additionally skips a `backfill-schedule.json` write only
when the proposed JSON serialization is byte-equivalent to the current durable
schedule. Repeated starts of the same active plan and successful partial slices
commonly have no change. First activation, failure/cooldown changes, cleared
cooldowns and completion still await `atomicState` file and directory fsyncs before
in-memory schedule advancement. Persistence errors cannot advance memory. Result,
backfill-page and incremental checkpoints retain their existing durability.

The planned maintenance stop after page 5 had already acknowledged 45,000 successes
and zero errors. SIGTERM produced resolver exit 128 and a scheduler cooldown; this
was not a graph-query failure. While the worker was fully stopped, only
`retry_cycle` and `retry_after` were cleared. The `last_failure` audit, active request,
cursor and totals were preserved. Private receipt:
`migration/lookup-expansion-deploy-20261206/maintenance-cooldown-clear.json`.

Keep the recovery target immutable for its request cycle. Changing its contents
behind a saved keyset cursor could skip newly added targets. A different target
requires a separately verified request/cycle; do not delete the previous state to
make it appear complete.

| State file | Meaning |
|---|---|
| `state/progress.json` | Existing live incremental checkpoint; historical recovery never resets it |
| `state/backfill-request-progress.json` | Requested recovery pages, acknowledged totals, cursor and completion |
| `state/backfill-progress.json` | Daily observation-history pages and fixed bounds |
| `state/backfill-schedule.json` | Preserved daily completion day, active cycles, failure cooldown and `completed_request` |
| `state/backfill-health.json` | Historical job health and semantic errors, separate from incremental health |
| `state/scheduler.json` | Job heartbeat, execution outcomes and currently running jobs |
| `state/change-feed-outbox/` | Durable pending result/feed publication; preserve on restart and rollback |

A child process exiting zero after one slice does **not** mean the entire backfill
is complete. Verify `status=complete` for the expected request cycle, its acknowledged
totals, and the scheduler's matching `completed_request`, then independently recount
current results.

### Verified graph-miss cache used for the completed recovery

Deployed image: `identity-pixel/app:1.2.3-efficient-schedule`, exact image ID
`sha256:aa7a624fb136f4f49cd2781f7d0d3bcf82783dd14be60ce487ea3534d28ad9db`.
The exact image passed 179 Node tests; 14 independent scheduler tests also passed.
The earlier graph-cache change also passed 19 independent validation tests.
Production absence proof was verified separately before activation.

[The optional cache schema](../deploy/identity-backfill-graph-cache.sql) defines
`pixel.identity_backfill_graph_misses_20261206` with `sha_bin FixedString(32)` and
`reference_revision FixedString(64)`, ordered by revision and SHA. Bootstrap creates
an **empty optional cache** and the grants include its read access. An empty cache
is safe: every hash follows the normal graph lookup. It is not proof of absence.

Two complete, narrow **any-row presence** queries returned zero matches for the
135,428 canonical target SHAs in both profile sources: the primary probe completed
in 75.8 seconds and the flat-source probe in 57.6 seconds. Exact negative-set
construction therefore produced 135,428 proven graph misses. All were loaded and
the entire hex-encoded hash set was compared successfully, not just a sample or
row count. A failed, incomplete or timed-out probe establishes no absence.

Pre-probe, post-probe and fresh pre-load source fingerprints matched:
`710097d1bf73ab0db9bd2c705b084eb77718caa1916da142505c0567561a5c92`.
The verified proof digest is
`335dc712c4803cf9a10c3cf1f5949a2a7c20227be651eea5606f5723eb4f4060`.
The proof, before/after fingerprints and negative-hash JSONL were copied under
private `state/lookup-graph-cache-20261206/` for operational backup coverage.
The 135,429 input hash/type targets map to 135,428 canonical SHAs. Because these
SHAs have no rows in either profile source, recoveries for this target set are
**email-only**, not additional full-profile matches. The completed recount below verifies the distinct recovered HEM and remaining
unmatched counts.

With `IDENTITY_BACKFILL_GRAPH_MISS_TABLE` enabled, the resolver consults the
cache only for results-based backfill whose target table exactly equals the
nonempty `IDENTITY_BACKFILL_REQUEST_HASH_TABLE`. Each entry must match the exact
computed resolver revision:

```text
a9ec95acd34cb8efdcf2335783bf540405fdc8ac69170a5b40d65da764fbc863
```

This digest includes the base source/reference revision, registry and resolution
algorithm. The algorithm revision is unchanged by this optimization. Only proved
negative SHAs are omitted from primary and flat-profile queries; canonical hashes,
MD5 ambiguity errors, verified email fallbacks, original metadata and feed
publication remain unchanged. Unknown hashes or a different revision use normal
graph queries. Cache read/parse errors fail the page before writes. Explicit
`--refresh`, incremental resolution and the daily observation sweep bypass it.

**Keep graph references frozen for the request.** There is no runtime physical
table fingerprint check. A graph import, mutation or view change requires disabling
the cache, completing fresh proof and assigning a new verified reference generation
before reuse. No graph imports are allowed while this cache-backed request runs.
Remove the cache environment setting after the request finishes, or disable it
immediately if any source changes. A matching old digest alone does not make
changed source data safe.
On recovery, either restore a proof-backed cache for the exact unchanged reference
generation or leave the cache empty/disabled and use normal graph lookups. Preserve
the existing incremental and historical checkpoints in either case.

## Private reference additions and backup coverage

The 67 independently imported pairs are retained in the private
`state/lookup-reference-20261206-extra-pairs.jsonl` snapshot, with reference/import
metadata in `state/lookup-reference-20261206.json`. Both live under the operational
backup's included `state/` tree and remain excluded from Git. Native database
backups also contain the populated lookup tables once a newer completed snapshot
includes them. Confirm the selected archive/snapshot actually contains these
additions; a pre-expansion database snapshot cannot be assumed to include them.

When rebuilding from an older database backup, restore these private state files,
create the reviewed lookup schema/views, seed and verify the owned local source,
then replay the independently verified additions and reconcile **both** indexes.
Recompute both hashes from each normalized email before replay. Do not infer the
67 additions from public documentation or load another project's runtime data.
Keep lookup activation disabled until counts, checksums and conflict checks pass.

The private target snapshot `state/lookup-recovery-20261206-hashes.jsonl` contains
135,429 `(hem_type, hem)` recovery targets. Its SHA-256 is
`5c57209e814a3cd3cbf7ba2125178361efdb6065d6a00ad67ce439f00472a892`.
Operational backups cover this private `state/` file. Validate the checksum, count,
unique hash/type keys and lookup coverage when restoring the target; never print
its contents or commit it to Git. This is separate from the optional negative cache.

Bootstrap now includes the new lookup schema and registry registration SQL, and
private account/bootstrap configuration preserves the new SELECT grants. Bootstrap
is **not** a data restore: it does not reconstruct the immutable recovery target.
Before starting a restored worker with `IDENTITY_BACKFILL_REQUEST_HASH_TABLE` set,
restore/load that exact nonempty target and verify its expected hash/type rows,
lookup coverage, grants and matching request state. An empty table created merely
to satisfy a name check would incorrectly make a recovery scan appear complete.

Choose recovery state no newer than the selected database snapshot. Restore
`backfill-progress.json`, `backfill-request-progress.json` and
`backfill-schedule.json` from an operational archive created **before** that native
snapshot, following the same ordering rule as incremental and ingestion checkpoints.
Never pair a later cursor or `completed_request` with an older database that lacks
its acknowledged results. The native manifest explicitly embeds incremental and
ingestion checkpoints; the operational archive supplies these additional backfill
state files. Validate archive/snapshot times and request state before starting the
single worker; preserve its outbox and target data from the coherent restore set.

Fresh native snapshot `20261206T010202Z` was created and consistency-verified after
target completion/recount while the worker was paused. It contains 7,225 native files,
**4,505,171,784 physical bytes**. The worker resumed after snapshot verification.
The remote backup completed at **2026-12-06T01:16:45.746709Z**, the one-off job exited
zero and `database-active.json` is absent. Its final manifest SHA-256 is
`7c66d83e922933ea9d81f22c65aa5b82b63e71b665df3bb7ed972bcbba714341`.
Receipt: `migration/lookup-expansion-deploy-20261206/final-backup-complete.json`.
The independent remote-only restore passed at **2026-12-06T01:24:35.677879Z**.
It downloaded **54 objects / 553,422,403 bytes** across all **24 native chain
members**, then restored two tables into an isolated database. Registry rows:
**5**, checksum **15231718597169388120**. Canary rows: **2**, checksum
**15963445422772524825**. Both matched the live tables; the isolated database was
removed. Metadata and data entries for both new lookup indexes were also confirmed
present. This is a selective two-table restore, **not a full database rehearsal**.

The initial selective download omitted cross-table deduplication dependencies.
The corrected dependency audit fetched five additional one-byte `count.txt`
objects and the retry passed. Evidence from both attempts was retained; production
tables and native backup directories were untouched. Future selective restores
must follow these deduplication references across tables, not only table paths.
Private completion receipt:
`migration/lookup-backup-restore-20261206/lookup-restore-20261206T011733Z-7d7168d6/retry-28ee7f98/summary.json`.

Use the **01:01:54 UTC operational archive** as this native snapshot's authoritative
checkpoint pairing. Later hourly archives may include updated documentation, but
their later checkpoints must not replace the earlier recovery state against this
same native snapshot.

The upload resumed at 01:08:54 UTC with `identity-pixel/backup:1.2.5-progress-throughput`,
exact image `sha256:8718af63e2c4e8b180cf185f70cd7de4d71db087840cba0753b2642b3f2043c2`.
All 25 backup tests passed in that exact image with no network. The existing active
job and 791 acknowledged files (4,441,000,730 bytes) were retained at the handover;
no second native snapshot was created. Sixteen file workers remain bounded. Durable
progress now commits every 256 files or 30 seconds, and after the final batch.
Only health snapshots avoid fsync; active state and publication manifests stay
durable. The queue refills before commit and the interval starts after health
publication returns, removing the repeated tiny-file checkpoint stalls. The resumed
upload completed in **7 minutes 51 seconds**, including durable finalization; this
was the existing 01:02 snapshot, not a fresh-job benchmark. The regular backup
daemon was recreated at 01:17:31.278 UTC on this same image; no other services
were recreated for that step. See the
[backup report](BACKUP_IMPROVEMENTS_2026-12-05.md) for retention and recovery details.

## Verified final recovery and remaining unmatched hashes

The independent recount was generated at **2026-12-06T01:00:26.433Z**. These are
actual latest-result measurements, not projected lookup coverage. A HEM is a
unique original hash/type pair; MD5 and SHA256 are not collapsed into unique people.
Unmatched means no successful email or profile resolution.

| Fixed comparison population | Distinct HEMs | Unmatched before | Actual newly resolved | Unmatched after | Remaining MD5 | Remaining SHA256 |
|---|---:|---:|---:|---:|---:|---:|
| Export cohort, November 20 10:32:12–December 5 21:30 UTC | 469,910 | 92,597 | 18,778 MD5 | 73,819 | 49,975 | 23,844 |
| Frozen all-time baseline | 3,121,952 | 641,989 | 135,428 MD5 + 1 SHA256 | 506,560 | 332,939 | 173,621 |

All **135,429 newly resolved HEMs are email-only**. The recovery added **zero full
profiles**; existing full-profile matches were retained. No frozen hashes were
lost or regressed, and no target hash has remaining unresolved result IDs.

Live traffic is separate from the fixed baseline. Between baseline and the 01:00
recount, **2,354 new HEMs** arrived, including **378 unmatched**: 246 MD5 and 132
SHA256. The current all-time dataset at that recount therefore contained
**3,124,306 HEMs**, with **506,938 unmatched**: **333,185 MD5 + 173,753 SHA256**.
Do not compare this larger live total directly with the frozen baseline to estimate
backfill gain; use the fixed-population transition counts above.

The durable backfill completed **510,813 result writes**, all successful, over 52
pages with zero invalid/skipped/not-found/error outcomes. Independent ID-level
verification checked all **510,789 frozen target result IDs** (510,788 MD5 and one
SHA256), confirmed that every ID remained present and resolved, and found **zero
changes** to original `observed_at` and custom parameters. These are different
measurement scopes: the fixed-ID audit checks the pre-recorded target set; runtime
counters include eligible records seen during the run. Neither result count is a
count of unique people or additional distinct HEMs. The early 510,736-ID planning
measurement was superseded by this complete fixed-ID audit.

| Final check | Verified outcome |
|---|---|
| Lookup/index reconciliation | Both indexes: 20,013,581 rows, checksum `14986490949527761300`; zero observed-input bridge conflicts, 357 existing matches unchanged |
| Worker image | `1.2.3-efficient-schedule`, exact image above; 179 image tests and 14 independent scheduler tests passed |
| Controlled canary | 4/4 successes; original metadata preserved, acknowledged feed, empty outbox |
| Acknowledged request completion | `2026-12-06T00:59:56.950Z`, 52 pages, 510,813 successes, zero errors |
| Frozen target verification | 510,789/510,789 IDs present and resolved; zero metadata changes |
| Frozen hash preservation | Zero missing hashes, zero regressions; all eight recount checks passed |
| Graph source integrity | End-of-run physical source fingerprint matches the proof fingerprint |
| Fresh operational/raw/native backup | Snapshot `20261206T010202Z` remotely complete 01:16:45.746709 UTC; 7,225 files / 4,505,171,784 bytes; selective remote-only restore through all 24 chain members passed 01:24:35 UTC |
| Live runtime verification around 01:10 UTC | Sole worker, graph-cache setting absent, caught up; five jobs exit 0, outbox empty, 707 replay files with zero pending ranges |

Private evidence:
`migration/lookup-expansion-20261205/recounts/20261206T010000Z/summary.json`.

The post-resume incremental check processed 444 candidates: 380 successes,
64 not found, zero errors. Its checkpoint reached 01:06:10 UTC and reported caught
up. Capture, resolver and replay checks passed. The one-off backup writer subsequently exited zero; the regular backup daemon
resumed on `1.2.5-progress-throughput` at 01:17:31.278 UTC.
All eight services were healthy at 01:17:59 UTC; receipt:
`migration/lookup-expansion-deploy-20261206/final-runtime-health.json`.
External consumer polling and provider-yield outcomes remain separate from this
local runtime check.
The temporary graph-cache setting is removed after this completed request;
keep its proof and completed-request marker. The verified lookup indexes and live
views remain active so future eligible hashes can resolve through the pipeline.

## Tests completed before activation

The exact `1.2.3-efficient-schedule` image passed **179 Node tests**, with
**14 independent scheduler tests** also passing. Coverage includes verified
MD5 bridge/fallback resolution, duplicate and conflicting edges, fallback email
hash verification, profile-success preservation, earliest observation/custom
metadata retention, reviewed bot policy, bounded-page cursor consistency, corrupt
state rejection, source interruption, lost-write acknowledgement and safe resume,
requested/daily scheduling, retry cooldown and change-feed publication behavior.

An isolated temporary ClickHouse database test passed explicit historical seed,
normalization, rejection of unverified or mismatching input, automatic future
insert materialized views, SHA mirror population, repeat seed deduplication and
indexed lookup. Only that temporary test database was removed.
Read-only production checks validated bounded result/observation query shapes,
source-result cursor lengths, resolver grants and the trailing-zero binary-key
case. Source syntax and whitespace checks passed. The separate historical request
verification is also complete: all eight recount checks passed and its durable
completion marker is retained. Fresh remote backup completion and the independent
selective restore probe are also verified. Full database restore rehearsal and
final standalone sign-off remain separate work.

## Activation, recovery and rollback

### Controlled activation

1. Save private before-state evidence: worker image/configuration, registry rows,
   incremental and historical checkpoints, schedule, dataset marker and outbox.
   Verify current capture/replay/database/reader health. Do not broadly reconcile
   Compose or start a second resolver.
2. Finish independent source/MD5/SHA row-count and checksum reconciliation, verify
   both indexed lookup predicates, and complete the correctly typed conflict audit.
   Confirm the immutable recovery and canary tables and resolver read grants.
3. Activate the reviewed registry entries and bridge setting only after the data
   is verified. Record the reference/algorithm revision. The activation SQL is
   idempotent for a new source name; after an explicit disable, reactivation needs
   a new higher-version enabled registry row rather than assuming this seed SQL
   overrides the disabled record.
4. Stop the existing sole worker cleanly before any controlled canary writer.
   Verify it is stopped and preserve its checkpoint/outbox. Run the canary through
   the candidate resolver with separate historical state; inspect acknowledged
   results and feed behavior. Do not run canary enrichment beside a live worker.
5. After canary success, recreate/start **only the worker** with the exact tested
   image and reviewed settings. The worker's explicit request starts the recovery
   automatically, interleaved with incremental work. Capture, database, reader
   bridge, ingress and unrelated services do not need broad recreation.
6. Verify requested-cycle completion and independently recount HEM outcomes and
   remaining misses. Recheck incremental freshness, replay pending/error counts,
   result/feed publication, duplicate identities and worker health. Update this
   document, the deployment record and handoff with actual completion evidence.

### Safe resume

Keep the same image, reference revision, request token, immutable target table
and state files when resuming an interrupted cycle. A completed page's saved cursor
is authoritative; unacknowledged writes may be replayed idempotently. Do not reset
`progress.json`, delete historical cursors, mark a request complete by hand, or
clear the feed outbox to hide lag. A request completes once; the daily safety sweep
continues afterward. Use the same preserved request after a temporary pause.

An interrupted seed can leave base and mirror tables out of sync. Reconcile
missing verified rows and verify both indexes before enabling them; do not drop
original data or rebuild the shared graph as a shortcut.

### Rollback

Stop the sole worker before changing resolver activation. Preserve the current
checkpoint, historical state, schedule, outbox, import receipts and before-state
snapshots. Disable only the two new fallback source names with explicit newer
registry versions (`verified_email_md5_v1`, `verified_email_sha256_v1`), remove the
extra-bridge activation and requested recovery settings, and restore the reviewed
previous worker configuration/image if the code itself must be rolled back.
Restart only one worker after configuration is consistent.

The new verified tables and their evidence can remain intact and inactive. Do not
drop the original bridge, source/reference copies, historical results, shared
accounts or newly acknowledged valid results. Registry/config rollback is not a
request to erase recovered identities. If retaining the new bounded worker while
rolling back only lookup activation, preserve its daily/request state for later
resume. A complete image rollback also restores the old backfill scheduling defect;
monitor freshness and use the recorded recovery plan instead of running a second
resolver to compensate.

## Evidence

Private evidence is under:

- `migration/lookup-expansion-deploy-20261206/`: before-state snapshots, candidate
  build/tests, schema contract test, seed/reconciliation receipts, binary-key and
  resolver-grant verification, target-table preparation and later activation records.
- `migration/lookup-expansion-20261205/`: source coverage, baseline measurements and verified final recount.
- `migration/hash-sample-local-check-20261205/`: exact sampled hashes, checked local
  tables and the independently verified missing MD5 fallback example.
- `migration/backfill-reliability-20261206/`: backfill/scheduler tests and bounded
  query verification.

These paths contain private data or operational configuration and are excluded
from Git. Never print credentials or publish raw private source records with the
public documentation. The originals and all active checkpoint state remain owned
and preserved under the project instructions.
