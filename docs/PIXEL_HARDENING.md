> Historical deployment notes. Current operations: [standalone architecture and recovery](STANDALONE.md) and [DEPLOYMENT.txt](../DEPLOYMENT.txt). Older cron, image, database, and cross-project references below are not current instructions.

# Pixel 1.0.7: execution, capture and recovery

**VERSION: v3** · 2026-09-17
CHANGELOG:
- v3: record final packaging, 146 passing tests and the unresolved measured identification decline
- v2: retain failed byte ranges without starving later replay, and record production capture checks
- v1: document the measured 1.0.7 rollout, focused reliability changes and rollback

## Deployment and scope

Listener release 1.0.7 started at **2026-09-17 06:23:16 UTC**. The image is
`rktad/listener:1.0.7`; the identity script marker is `ds-px-v8-obf14`. Every new
identity POST includes additive JSON field `pxv: "1.0.7"`, including telemetry.
Forms remain byte-identical, with their existing separate collector contract.
The listener was recreated at 06:56:28 UTC with the same browser script and the
final host-replay pending-range fix included in its image. All seven checked
capture/pixel source files match the running image; the database was not restarted.

No provider endpoints, publisher IDs, proxy settings, country allowlist,
company enrichment, identity resolver, database schema/grants, DNS or Tailscale
configuration changed. No new service or schedule was introduced. The existing
host cron scripts use the updated replay and monitoring code.

The script uses a document-local registry keyed by installation plus decoded
`pppid`. Repeated identical invocations, including mixed CDN/Fortnum aliases,
execute providers once. Different page IDs, installations and documents still
execute independently. Legacy/invalid correlation values fail open and retain
their previous execution behavior. Raw `u` is unchanged. The upstream loader
still owns `pppid`; the existing `dsb` browser cookie is unchanged.

This guard is not a fix for a site embedding two different page IDs. The stale
generated tags found on webuytickets.com need a source/template correction:
see [WEBUYTICKETS_INSTALL_FIX.md](../../pixel_resolution_ip2company/docs/WEBUYTICKETS_INSTALL_FIX.md). No CMS credentials
or repository for that site were available, so that external edit is pending.

## Browser reliability

- Removed global overrides of the customer page's console methods.
- Provider setup errors are isolated so one leg cannot prevent the others.
- Every started provider emits at most one terminal outcome; JSON null/false
  produces an empty result rather than silently omitting completion telemetry.
- Fetch deadlines cover headers and JSON body parsing, including browsers
  without AbortController; callbacks after completion cannot send late results.
- Provider deadlines remain nominally six seconds for the fetch legs and eight
  seconds for LiveIntent. The old fetch bug accepted some bodies after six
  seconds. Correct enforcement may therefore remove late results; live
  measurement is required, not an assertion that identification cannot drop.

Normal successful execution still makes ten collector POSTs: seven telemetry
and three provider results. A complete execution directly initiates 11–14
requests including the loader and provider calls, excluding provider-internal
requests/redirects. No result cache, telemetry batching or browser retry queue
was added. Beacon queue acceptance remains weaker than server acknowledgement.

## Capture and live database writer

The HTTP handler appends capture JSONL before responding. Failed appends reject
that request, but the promise chain recovers for later requests. After a failed
append, the next record starts in a new file so a possible partial last line is
not concatenated with a valid record. A partial log tail remains available for
inspection. Append acknowledgement is not a host-power-loss fsync guarantee.

Queued log data is limited to 32 MiB and 2,048 records by default. Overrides:
`LISTENER_LOG_QUEUE_MAX_BYTES`, `LISTENER_LOG_QUEUE_MAX_RECORDS`. Overflow is
explicitly rejected with HTTP 503; disk failures return 500. These limits bound
the append backlog, not all concurrent incoming HTTP-body memory.

The live sink counts queued and active records together, bounded to 2,000
records/32 MiB of serialized row data. It flushes at 50 records or 250 ms,
attempts each required table independently, and applies a ten-second deadline
through response-body completion. Inserts are synchronous with
`wait_end_of_query=1`; even HTTP 200 with a nonempty INSERT body is a failure.
Failures/overflow remain in JSONL for replay instead of accumulating in memory.

Only records whose required inserts succeeded receive a complete status row:
`raw_done=organized_done=payload_done=1`. No-payload requests count that step
complete. Partial/failed live writes do not write incomplete replacement rows.
Shutdown waits for the active flush and drains later batches with a 25-second
deadline; remaining records stay replayable. Compose allows 60 seconds to stop.

## Bounded replay

The existing five-minute, externally flocked cron still calls
`scripts/run_ingest_cron.sh`. Its default invocation scans newest log files
first, then history, with a maximum 50,000 lines or 180 seconds checked between
batches. Each status lookup contains at most 500 request IDs and uses the
status table's sorting key. Encoded input batches are at most 16 MiB; status
responses at most 2 MiB. There is no full status-table preload.

Replay atomically checkpoints forward byte offsets and unresolved byte ranges
in private `logs/ingest-checkpoint.json`. Failed records remain referenced in
retained JSONL while later valid records can proceed. Existing v1 checkpoints
remain compatible. File inode/device and length are checked before reusing an
offset. Newer traffic is processed first on each run; remaining budget gradually
processes historical files. Historical completeness has not been established
by deployment smoke checks.

Only fully successful records receive status 111, preventing partial retries
from replacing completion flags. Raw and each derived output are handled
independently. Malformed field types are left unpromoted while raw capture is
retained. Data-type insert failures are split by request; an outage retries
whole batches without a storm of per-record queries. INSERT acknowledgement
checks also reject late errors in an HTTP-200 body.

Unresolved failures are reported in private `logs/dlq-YYYY-MM-DD.jsonl`. Their
byte ranges are persisted atomically with forward progress, so one bad line
cannot repeatedly consume the entire run budget. Early retries use at most
10% of the line budget, capped at 1,000 lines; retry cursors rotate across files
and ranges. Remaining budget processes later records, then pending work when
forward work is caught up. Range fragmentation is capped at 1,024 per file by
conservatively merging ranges; already-completed rows inside them are skipped.
No failed record receives status 111. `pending_ranges` and `pending_bytes` remain
visible, and a run with unresolved ranges does not report success. Malformed
complete lines still need investigation; unterminated tails wait for a later
append. Checkpoint-write failure retains the previous durable state for replay.

Provider hashes retain received case, and payload JSON retains received text
instead of being reserialized. Raw bodies retain exact bytes. An old lowercase
organized row may coexist with a newly replayed case-preserved row if its old
completion status was missing, because the sorting key includes the hash.
No historical deletion or destructive normalization was performed.

For a bounded manual check, use the same external lock as cron (inspect the
active crontab for its path), then run:

```bash
scripts/run_ingest_cron.sh --since-minutes 10 --max-records 5000 --max-seconds 90
```

Filtered checks cannot update the history checkpoint. An exit code of zero with
`budget_exhausted: true` means the bounded run succeeded, not that all history is
complete. Completed offsets plus file sizes are needed to assess backlog.

## Validation and identification measurement

- 146 automated tests passed after the final review, including queue/deadline failures,
  complete-only status updates, replay checkpoints and browser execution rules.
  Tests cover permanent bad lines, recovery of transient failures behind them,
  and atomic checkpoint-save failures.
- 36 old/new real-browser comparisons passed across Chromium, Firefox and WebKit.
  Controlled normal/duplicate/alias fixtures retained the same unique provider
  identifiers; duplicate executions fell from 20 to 10 POSTs. Different page IDs
  retained separate executions.
- A native streamed-body fixture timed out at 6.011 seconds; the old code had
  accepted the response at about 8.52 seconds.
- An isolated ClickHouse 24.8 instance loaded the actual capture schema. Two
  live fixture records, including malformed fields, were saved; a third with a
  simulated failed live raw insert was recovered by replay. After a real status
  table merge, another replay skipped all three complete records.
- Production cron completed two initial 50,000-record status checks in about
  8 and 14 seconds, with zero failures. Those checked rows were already complete.
- Production 06:24–06:28 UTC: all 6,812 JSONL request IDs were present in raw and
  organized, and all 1,309 expected payload request IDs were present. All captured
  responses in that window were 200. This is a bounded check, not historical proof.

See [PIXEL_IDENTIFICATION_MEASUREMENT.md](PIXEL_IDENTIFICATION_MEASUREMENT.md).
The immutable baseline is 543/1,819 browsers (29.85%) in 05:06–06:06 UTC; the
same hour yesterday was 34.15%, illustrating natural variation. The existing
health cron compares mature 60-minute windows every five minutes, including
release/install cohorts. `PIXEL_ID_BASELINE` points to the private baseline.
Results and possible-drop flags are local in `logs/leg-health.log`; no additional
Slack message or webhook was configured.

At least 500 browsers per compared cohort, a 10% relative decline and separated
descriptive 95% intervals are required for an identification flag. Smaller or
uncertain differences remain visible as rates/counts. This is a historical
comparison, not a randomized experiment or proof that no smaller loss exists.
Received email hashes and resolved people are different metrics; resolver lag
and loader/server health need separate checks.

The first mature post-deployment window, 06:24–06:54 UTC, measured **222/857 =
25.90%**. The frozen matching-duration baseline was **240/730 = 32.88%**, triggering
the configured possible-drop investigation flag. The immediate pre-deployment
window was **234/768 = 30.47%**; that comparison has overlapping intervals.
Provider errors and lower rates already appeared before deployment, and the
checked pre-deployment successes were not beyond the newly enforced timeout.
The release remains live, but identification impact is **unresolved**. Do not
describe these results as proof of unchanged identification. The measurement
runbook contains all three comparisons and the limits of causal attribution.

## Rollback

Pre-release tracked sources are archived at
`backups/pixel-hardening-20260917/before.tar`; the previous container image ID is
in `before-container.json`. The previous `rktad/listener:1.0.6` image is retained.
Do not roll back the capture database or change collector DNS to roll back JS.

For a browser-only rollback, restore the old generated identity template from
the archive into a separate build context, retain the corrected server/sink and
replay code, build a distinct rollback image, and recreate only the listener
using `docker compose --env-file listener.env ... --no-deps listener`. Restored
old-template POSTs lack `pxv` and appear as legacy. A full 1.0.6 image rollback
also reintroduces the old server/sink defects; it is an emergency fallback,
not a reason to undo working replay. Preserve logs and checkpoints.

Review artifacts and aggregate samples are private under
`exports/pixel-hardening-20260917/`; they are not new production services.
