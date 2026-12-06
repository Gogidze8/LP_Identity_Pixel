# Identity pipeline operational review — 2026-12-05

Read-only review around 20:50–20:57 UTC. No runtime configuration, service,
checkpoint, provider behavior or source data was changed. This is an observation,
not standalone migration or restore sign-off.

## Findings and priorities

### 1. Historical resolution blocks fresh resolution

The worker is unhealthy. At 20:55 UTC its acknowledged incremental checkpoint
was 20:12:51, approximately 43 minutes behind. The latest incremental run itself
succeeded: 3,467 processed, 2,937 successful identities, 530 not found, zero errors.

The daily backfill has not completed for December 5. Dedicated ClickHouse recorded
68 code-209 socket-write timeouts today for unbounded history candidate queries,
from 03:20:24 through 20:33:17. The last inspected backfill began at 20:15:58;
its upstream query timed out at 20:33:17, while the worker was still consuming
buffered rows at 20:55. It had examined 3,301,000 candidates, all skipped.

`scripts/worker.mjs` runs incremental resolution and the full historical backfill
sequentially in one loop. Failed backfills remain due and retry on the next loop,
without a separate retry cooldown. `src/identity-enrich.mjs` streams the entire
history query and pauses consumption while each batch is processed. The observed
failure is a 30-second socket-write timeout, followed by client `terminated`
errors. Slow consumption/backpressure is consistent with the code and logs.

Recommended fix: bounded, resumable historical pages/windows with durable progress;
run fresh incremental work between historical chunks; add failure cooldown. Keep
one resolver writer and advance checkpoints only after acknowledged persistence.
Do not reset progress, mark the backfill complete, or merely hide the health alert.

### 2. Change-feed consumption is behind; destination acknowledgement is unknown

The local reader bridge works: bounded authenticated reads passed for results,
changes and commits. The host cluster points to 127.0.0.1:19000 and its observed
error counter was zero. This is not a recurrence of the old container-IP outage.

The known external consumer's latest successful change-feed page was served at
07:01:42 UTC. Reconstructing that page gives a last served event of
07:01:30.361005. At the 20:53 measurement, beyond that page there were:

- 63,547 stored change publications.
- 53,802 distinct successful source-result IDs.
- 9,471 distinct profile IDs among those successes.

These are updates/provider records/repeat visits, not a count of new leads or
unique people. A server-served page is not proof of destination persistence.

During the audit the consumer resumed **results-table validation reads**:
28 successful queries, 16,840 returned rows, from 20:52:58 through 20:55:56.
Those queries request payload checksums/validity and selected result IDs. No newer
change-feed page was observed. Thus earlier observations of no recent identity
reads were superseded, but feed catch-up and application delivery remain unproven.
Do not subtract returned validation rows from the feed backlog: their overlap and
destination acknowledgement are unknown.

The consumer peer is online through Tailscale, but SSH port 22 refuses connections.
Its worker logs/checkpoint are needed to explain the polling gap. An access-route
question was sent to the user. Across the inspected rolling seven days, there were
29 external identity read exceptions on December 4: 5 row-limit and 24 byte-limit
errors. Optimize bounded consumer queries before considering larger limits.

### 3. Capture and replay are healthy; browser delivery has blind spots

Capture, ingress, tunnel, ClickHouse, reader bridge, backup and bot guard were
healthy. Recent replay cycles had no failed records, transformation errors, insert
errors, pending ranges or pending bytes. The result outbox was empty.

For the complete December 4 20:30–December 5 20:30 UTC window, origin logs show
1,163,482 POST /id responses with status 200, two with status 502, and 12,688 with
status 0 (no completed response). Status 0 does not establish data loss: capture
may finish before the connection closes. Requests never reaching the origin are
not measurable from these logs.

Of 105,578 provider-success reports in matched start cohorts, seven lacked a
matching data POST. None of the matched successful data POSTs lacked a valid hash.
This is a telemetry consistency check, not an end-to-end delivery guarantee.

The browser currently treats sendBeacon queue acceptance as success; fetch fallback
does not check acknowledgement or retry. Recommended improvement: stable event
IDs, acknowledged delivery, a bounded retry outbox and server deduplication while
preserving all provider and browser identifier behavior.

### 4. Provider errors improved, but identification yield is mixed

Distinct received start cohorts per install/run/provider, with a 120-second
terminal grace and the existing reviewed bot-UA exclusions. Current window is
December 4 20:30–December 5 20:30 UTC; previous is the preceding 24 hours.

| Provider | Current starts | Current error rate | Previous error rate | Current success rate | Previous success rate |
|---|---:|---:|---:|---:|---:|
| LI | 155,641 | 14.22% | 17.14% | 17.68% | 22.07% |
| FXF | 154,597 | 6.84% | 8.43% | 28.84% | 14.19% |
| TD | 153,907 | 12.58% | 14.24% | 21.75% | 25.39% |

LI reports 16,064 script-load errors, 3,260 generic resolve errors and 2,806
timeouts. FXF and TD mostly report generic fetch/load failures. These labels do
not distinguish blocking, connectivity, consent or provider faults. Empty results
are valid no-matches, not transport failures. Missing terminal reports were 4.51%
LI, 3.33% FXF and 3.58% TD; they are not automatically lost visitors.

Add bounded, allowlisted diagnostics for load/resolve phase, elapsed time,
visibility, CSP and expected/actual publisher configuration. Do not infer competitor
interference or promise first execution from this telemetry. See the existing
November 15 provider-interference report for controlled browser findings.

### 5. Capacity and recovery need attention

The filesystem is 85% used, with approximately 2.7 TB free. Dedicated ClickHouse
data occupies approximately 3.53 TB; project logs approximately 186.8 GB. Live
directory measurements can race ClickHouse part replacement. Host memory was not
under pressure in the sampled observation.

The last completed database backup began December 4 at 09:17 UTC and completed
at 20:40:59, roughly 24 hours before this audit; its snapshot start is roughly
36 hours old. A new database backup began December 5 at 20:43:57 and is uploading.
Today's raw backup completed at 20:43:57; operational backup completed at 20:41:02
and passed download verification. Backup health reports no failure. Long database
backups and scheduling after completion make a healthy daemon insufficient proof
of a fresh recovery point. Full restore-chain validation remains outstanding.

Set recovery-point age and capacity alerts, review backup cadence/throughput and
validate restoration. Define retention only after backup coverage and replay needs
are verified; preserve all incremental bases and shared originals.

### 6. Known-bot enforcement passed its current checks

Hourly verification completed at 20:52:53: all 18 blocked probes and both browser
controls passed. Existing declared-automation policy includes OpenAI signatures.
This validates the tested signatures, not detection of every bot or 99.9% accuracy.
No new heuristic/IP blocking was added.

## Evidence and limits

Private query text, aggregated results and state snapshots are under
`migration/recheck-20261205/`. Key files: `current-providers.sql`,
`previous-providers.sql`, `error-reasons.sql`, `backfill-failures-today.sql`,
`consumer-backlog.sql`, `consumer-resumed-summary.sql`, and their result files.
Origin counts are in `edge-counts.json`. Snapshot timestamps differ because this
was a live audit. Bulk Docker-log collection was unreliable; do not interpret an
empty collection as zero jobs. Backfill failure totals come from ClickHouse logs.

No remote consumer application state was available; no full restore, frontend
behavior change, destructive test or production restart was performed. Prioritize
the backfill scheduler fix and consumer delivery investigation, then browser
acknowledgements, capacity/recovery controls and richer provider diagnostics.
