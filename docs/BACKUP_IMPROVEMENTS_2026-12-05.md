# Backup performance, retention and recovery verification — December 5, 2026

Current uploader: **`identity-pixel/backup:1.2.5-progress-throughput`**, image
`sha256:8718af63e2c4e8b180cf185f70cd7de4d71db087840cba0753b2642b3f2043c2`.
Its exact `/app/backup.py` passed **25 isolated tests with no network**. It resumed
native job **20261206T010202Z** at **December 6, 01:08:54 UTC**, preserving the
existing snapshot, lineage and acknowledged upload map (791 files, 4,441,000,730
bytes at handover). The native snapshot completed remotely at
**2026-12-06T01:16:45.746709Z**: **7,225 files, 4,505,171,784 physical bytes**. The
one-off writer exited zero and its active job file is absent. Completion manifest
SHA-256: `7c66d83e922933ea9d81f22c65aa5b82b63e71b665df3bb7ed972bcbba714341`.
The independent remote-only two-table restore through all **24 native chain
members passed at 01:24:35.677879 UTC**, with matching row counts and checksums.
The worker resumed at 01:03:04 UTC without its temporary graph cache. The regular
backup daemon resumed on `1.2.5-progress-throughput` at 01:17:31.278 UTC.
No database restart or new native snapshot was needed for this uploader update.

The December 5 completed backup/retention evidence below remains valid historical
evidence; it is separate from the current December 6 upload. Full standalone
sign-off is not implied.

## December 6 progress-write bottleneck and fix

Large files transferred quickly (over 4.17 GB at an observed 112 MB/s), but the
remaining tiny files progressed at roughly three per second. The coordinator
performed durable active-state and health writes every 32 files/five seconds;
health publication delayed worker refills, and resetting the timer before that
publication could immediately trigger the next interval again.

The deployed defaults are now `BACKUP_PROGRESS_BATCH_FILES=256` and
`BACKUP_PROGRESS_INTERVAL_SECONDS=30`, validated within 1–4,096 files and 1–300
seconds. The upload queue refills before a blocking progress commit, with at most
16 futures and 16 SDK workers. The next interval starts after commit and health
publication return. `health.json` alone uses private atomic rename without fsync.
Active upload maps, success records, metadata and completion manifests retain their
existing durable writes. The final acknowledgement map is committed before native
metadata and the completion manifest publish. Stop/failure drains acknowledged
in-flight work; a crash may safely repeat the uncommitted batch plus bounded
in-flight completions. No unacknowledged file can appear in the completion manifest.

The six added tests cover health-only fsync isolation/private atomic replacement,
configuration bounds, delayed health/durable commits without a checkpoint storm,
interval commits under continuous acknowledgements, refilling during a commit,
and failed-progress-write resume without publishing metadata or false completion.
The existing 19 backup/retention/recovery tests remain passing. The resumed upload
completed in **7 minutes 51 seconds**, including durable finalization, against a
snapshot started around 01:02. It is not a fresh-job benchmark. The completion
receipt is `migration/lookup-expansion-deploy-20261206/final-backup-complete.json`;
the independent restored probe passed; details follow.

The **01:01:54 UTC operational archive** supplies the authoritative recovery-state
pairing for this native snapshot. Later hourly archives can contain newer docs but
must not replace its checkpoints against the same older database snapshot.

## December 6 verified remote restore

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

## December 5 verified outcome

- Native snapshot **20261205T204357Z** completed remotely at **2026-12-05T22:27:43.216001+00:00**:
  **9,568 native files, 27.77 GB** of physical incremental files,
  plus the completion manifest. Its logical database size includes the retained base
  chain and must not be confused with incremental transfer size.
- The in-progress job finished about **22.0 minutes after the parallel-upload
  upgrade at 22:05 UTC**, including controlled tuning restarts. Approximately 0.12 GB
  had already been uploaded by the old loop. This was a resumed real job, not a clean
  benchmark of a new daily backup. The previous completed backup took about 11 hours
  23 minutes from snapshot start to completion; work sizes differ.
- During the large-file phase, acknowledged transfer averaged approximately
  **124 MB/s** over the observed session. Tiny-file request latency remains material;
  this bulk throughput is not a promise for every file or future run.
- Removed **533 old raw journals (141.06 GB)** and
  **2 terminal failed native snapshots (102.16 GB)**:
  **243.22 GB total**. Audited paths were confirmed absent. Disk utilization
  fell from the reported 85% to 84% (`df` rounded), with roughly 3.1 TB available.
- A small reference table restored successfully from an isolated B2 download through
  **all 23 members of the completed chain**, including the new snapshot.
  The restored **3 rows** and checksum
  **1149623403390916454** matched the live table. Only private probe metadata's
  base paths were rewritten; backup UUIDs and data checksums were preserved. The
  actual native backup directories were not altered by the restore test.
- **19 isolated tests passed** in the final image with 16 upload workers configured.
  They cover bounded concurrency, upload failure/resume, stopping with work in flight,
  withholding metadata/manifests on data failure, server-ack validation, stale recovery
  points, retention protection, checksum mismatches and scheduling. A live read-only
  lock check confirmed the sole backup writer holds its process lock.

This is a successful small-table restore through the remote chain, **not a full
production database restore rehearsal**. The completion manifest acknowledges every
uploaded native file; the restore probe intentionally covers one small table.

## What changed

The old daemon uploaded one file at a time, performed another metadata request for
every file, and rewrote/fsynced the full growing progress document after every file.
Thousands of tiny files turned modest incremental backups into hours of requests.

The new daemon uses 16 bounded file workers and a 16-worker SDK multipart pool,
with an eight-CPU and 4 GiB container limit. Large immutable files start first so
hashing and transfer overlap the small-file queue. One coordinator persists progress
every 256 completed files or 30 seconds (December 6 defaults). Successful in-flight uploads drain and
checkpoint on stop/failure; a crash may repeat the last uncommitted batch safely.

B2's returned acknowledgement is checked for file name, size and SHA256 metadata;
the pinned SDK also validates upload checksums. Per-data-file HEAD requests are no
longer repeated. Native metadata and the completion manifest still receive separate
publication verification and are always uploaded after data acknowledgements.
Existing file paths, manifest layout and native incremental format remain compatible.

Database scheduling is based on the previous snapshot's **start**, avoiding the old
24-hour sleep after a long completion. Operational/raw coverage and cleanup run on
hourly passes between database jobs. Due/resumable database work comes before cleanup,
so an unavailable old archive cannot prevent a new due backup from running. There is
still only one backup writer. Source graph/capture behavior and the resolver schedule
were not changed.

Health checks now require a recent heartbeat, an operational backup within 26 hours,
and both snapshot and completion ages within 36 hours. A late-finishing old snapshot
can no longer look fresh just because its upload recently completed.

## Retention safeguards

Raw journals older than seven days require all of: exact replay offset, matching
inode/device, no pending replay ranges, matching local SHA256, and B2 confirmation of
the compressed object's expected size/hash. The newest journal is preserved. Verified
deletion intents are durably journaled before unlinking, with batched fsyncs and bounded
parallel verification. Replay checkpoint entries are retained, and remote raw archives
remain available for restoration of older snapshots.

Native pruning is limited to terminal FAILED/CANCELLED jobs older than seven days,
excluding active/completed manifests and all referenced bases. **Completed snapshots
and their required bases are retained.** Remote lifecycle pruning and full-chain
rotation require a separate recovery plan; deleting an old full base would break the
current incremental chain.

Worker diagnostic logs rotate at 64 MiB with 30-day rotated retention. Edge logs already
rotate at 250 MB with 20 retained files; existing ClickHouse query/part logs keep their
14-day TTL. No blanket Docker prune or cross-project filesystem cleanup was performed.
Only the owned log and native-backup mounts became writable for guarded cleanup;
management credentials remain outside the backup service.

## Evidence and remaining work

Private evidence is under `migration/backup-improvement-20261205/`: baseline and live
health snapshots, upload samples, test output, cleanup totals, downloaded-chain probe
code, restore SQL/checksums and completion verification. Runtime state lives in
`state/backup/`; `retention-audit.jsonl` records intents, so an interrupted intent may
leave a file present rather than proving deletion by itself.

The resolver backfill timeout/scheduling defect was subsequently fixed; the
[December 6 lookup recovery](LOOKUP_EXPANSION_2026-12-06.md) completed 510,813
successful result writes with zero errors and an independently verified recount. Provider
browser failures and identity disagreements are documented in
[the provider review](PROVIDER_REVIEW_2026-12-05.md). Full database recovery rehearsal
and final standalone readiness remain separate work; no readiness marker was created.

References: [pinned B2 SDK API](https://b2-sdk-python.readthedocs.io/en/v2.10.2/api/api.html)
and [ClickHouse native backup/restore](https://clickhouse.com/docs/operations/backup).
