> Historical deployment notes. Current operations: [standalone architecture and recovery](STANDALONE.md) and [DEPLOYMENT.txt](../DEPLOYMENT.txt). Older cron, image, database, and cross-project references below are not current instructions.

# Pixel identification measurement

**VERSION: v3** · 2026-10-24
CHANGELOG:
- v3: durable resolver windows, operational health checks and bounded downstream-reader integration
- v2: record the mature post-deployment decline, baseline sensitivity and inconclusive-status reporting
- v1: define identification measurement, saved baselines and existing-cron monitoring

This is a read-only measurement of collected identifiers during the pixel 1.0.7
hardening rollout. No table, provider setting, account grant or scheduler is added.
The report uses the existing monitor account, which can read `datasdk.payloads`.
New identity POSTs carry `pxv: "1.0.7"`; older unversioned POSTs are called `legacy`.
The same browser can appear in more than one release or installation cohort.

## What the numbers mean

The agreed ID rate is exactly:

```sql
uniqExactIf(browser_id, md5 != '' OR sha256 != '') / uniqExact(browser_id)
```

The report gives the UTC window, distinct browser count, identified browser count,
rate and a descriptive Wilson 95% interval. The literal agreed definition includes
an empty browser ID as one distinct value when present. A separate identity-only
cohort excludes empty browser IDs and retains only `h`, `li`, `fxf`, and `td` tags.
Form capture is unchanged and remains included in the agreed overall definition.

An identifier means at least one received MD5 or SHA-256. It does **not** mean a
person successfully matched in `pixel.identity_results_v1`. That resolver has its
own schedule and result lag. Counts of hashes, result rows, page visits, browser
IDs and people are not interchangeable.

Rate windows end at least two minutes ago by default. Provider outcomes are
matched to actual `(installation, run, release, leg)` starts within the window;
terminal messages received in the following two minutes are included. Every leg
is classified once as `ok`, `empty`, `err` or `unknown` using its latest received
terminal message. Unknown means no terminal outcome was received; it does not
prove that the provider failed. Pixel `px/start` has no terminal event by design.

Request IDs, run IDs and browser IDs are counted distinctly so replay copies do
not inflate measurements. Installations, countries and releases are reported
separately. Provider tag cohorts contain only received provider-result POSTs, so
the provider success denominator is the started-run count in `legs`, not the
number of visitors in a provider tag cohort. Duplicate page pairs measure multiple
runs sharing `(installation, pppid)` within each release; repeated IDs across page
reloads also count. One legacy run plus one 1.0.7 run is not combined into a duplicate
in this per-release table, so it cannot alone establish absence of rollout duplicates.

## Running it

Use the existing credentials without printing them:

```bash
set -a
source listener.env
set +a
export CH_HTTP_URL=http://127.0.0.1:8124
export CH_USER=rktad_monitor
export CH_PASSWORD="$CH_MONITOR_PASSWORD"
node scripts/pixel_identification_report.mjs --minutes 60 --summary
```

Save an immutable private aggregate snapshot, or compare matching windows:

```bash
node scripts/pixel_identification_report.mjs \
  --start 2026-09-17T05:06:00Z --end 2026-09-17T06:06:00Z \
  --out exports/pixel-hardening-20260917/baseline.json

node scripts/pixel_identification_report.mjs --minutes 60 \
  --compare exports/pixel-hardening-20260917/baseline.json --summary
```

Known verification installations can be excluded explicitly with repeatable
`--exclude-install UUID` arguments. The report records all exclusions in its
window metadata and marks whether baseline/current exclusions match; there are
no hidden exclusions. Keep the same exclusions for a matched comparison.

An existing output path is refused to preserve the original baseline. Exports are
private and ignored by Git. Queries have a maximum one-day window, explicit time
PREWHERE filtering, two threads, a 1 GiB tracked-memory cap, a 45-second server
limit and a 50-second HTTP deadline. `payloads` is ordered by request ID, so time
filtering still requires reading its timestamp column; the limit is not a claim
of a timestamp index. No raw body, IP, browser ID or email is exported. Installation
IDs remain in full aggregate reports; the cron summary prints only installation
cohorts that trigger an investigation flag.

Exit codes: `0` report complete; `1` possible drop; `2` report/query failed.

## Existing health cron

The existing `scripts/run_leg_health_cron.sh` still runs every five minutes. It
now counts completed provider runs as well as starts, with a two-minute grace
period. Default thresholds:

- At least 100 starts before assessing a leg.
- Alert below 20% provider starts compared with received pixel starts.
- Alert below 80% received terminal outcomes for a provider.
- Alert above 50% reported errors for a provider.
- Empty results count as completed; they do not imply a failed provider.

Overrides are `LEG_WINDOW_MIN`, `LEG_GRACE_SECONDS`, `LEG_MIN_STARTS`,
`LEG_MIN_RATE`, `LEG_MIN_COMPLETION_RATE`, and `LEG_MAX_ERROR_RATE`.

Set `PIXEL_ID_BASELINE` in the private listener environment to enable the same
cron's additional ID-rate comparison. It uses `PIXEL_ID_WINDOW_MIN=60` and
`PIXEL_ID_GRACE_SECONDS=120` by default. Optional `PIXEL_ID_EXCLUDE_INSTALLS` is a
space-separated list of verification UUIDs, passed as explicit exclusions. No
extra timer or webhook is created.
Results and flags go into the existing `logs/leg-health.log`.

An identification flag requires at least 500 browsers in each compared cohort,
a drop of at least 10% relative to baseline, and non-overlapping descriptive 95%
intervals. Release cohorts and same-installation cohorts are checked separately
so aggregate traffic cannot hide a sufficiently sampled release regression.
When the sample is sufficient and the observed relative decline reaches 10%,
but the intervals overlap, status is `observed_drop_inconclusive` with no formal
alert. This is not a green verdict or a claim that identification is unaffected.
Received visitor volume falling below 20% of baseline over equal-duration windows
is separately flagged as possible traffic or capture loss; it is not called an
identification-rate regression.

These thresholds catch large regressions; passing does not prove that a smaller
loss is absent. A one-hour baseline is useful for rollout monitoring, not a
permanent expected level for every future hour, weekday or traffic mix. Compare
same-duration mature windows, inspect matching installations/countries, and use the
previous-day window as context. Review before replacing the saved baseline.
Repeated five-minute checks overlap and are not independent experiments.

A complete failure before any POST is received is invisible to a rate calculated
from payloads. The severe volume check can flag that possibility, but cannot tell
it apart from a real traffic drop. A deployment verdict must also check loader
responses, service health and browser tests. Before/after differences are not
causal proof; traffic composition and provider availability vary.

## Pre-deployment measurements

Private snapshots captured before deployment:

| Snapshot | UTC window | Identified / browsers | Agreed rate |
|---|---|---:|---:|
| `baseline.json` | Sep 17 05:06–06:06 | 543 / 1,819 | 29.85% |
| `baseline-30min.json` | Sep 17 05:36–06:06 | 240 / 730 | 32.88% |
| `baseline-previous-day.json` | Sep 16 05:06–06:06 | 654 / 1,915 | 34.15% |

The one-hour identity-only baseline is 542 / 1,818 = 29.81%. The initial one-hour
baseline has a descriptive interval of 27.79–32.00%. A deployment assessment must
show its actual measured post-deployment window and sample size; these baseline
numbers alone do not show whether the release preserves identification.

## First mature post-deployment result

Captured at 06:56 UTC on September 17, after allowing two minutes for outcomes:

| Window | Identified / browsers | Agreed rate | Descriptive 95% interval |
|---|---:|---:|---:|
| Original frozen 30-minute baseline, 05:36–06:06 | 240 / 730 | 32.88% | 29.57–36.37% |
| Immediate pre-deployment, 05:53–06:23 | 234 / 768 | 30.47% | 27.32–33.81% |
| Release 1.0.7, 06:24–06:54 | 222 / 857 | 25.90% | 23.08–28.94% |

The observed rate is lower. Against the original matching-duration baseline,
the decline is 6.97 percentage points (21.2% relative), and the configured
`possible_drop` investigation flag triggers. Against the immediate pre-deployment
window, the decline is 4.56 points (15.0% relative), but the intervals overlap:
`observed_drop_inconclusive`. Against the frozen one-hour baseline of 29.85%, it
is 3.95 points lower with overlapping intervals and unequal window durations.
The original frozen baseline remains unchanged; the immediate pre-deployment
snapshot was queried afterward from strictly pre-deployment timestamps.

This is not evidence of preserved identification, nor proof the release caused
the decline. Five-minute legacy samples were already declining before rollout,
while FXF/TD errors were increasing. In the immediate 20-minute pre-deployment
sample, none of the successful FXF/TD responses took more than six seconds.
Actual payload run IDs showed almost no duplicate page execution pairs; the
remaining reused pair spans browsers and cannot be fixed by the document guard.
Two low-yield sites also changed traffic volume without post-deployment timeouts
in the initial ten-minute sample. These observations constrain explanations;
they do not exclude a loss from newly slow responses after deployment.

The release remains deployed with the impact explicitly unresolved. The existing
five-minute job continues reporting rates, provider outcomes and possible-drop
flags. Its configured comparison is the frozen one-hour baseline, not an
automatically selected favorable baseline. There is no automatic rollback or
external notification. If a browser rollback is needed, retain the capture and
replay repairs; see [PIXEL_HARDENING.md](PIXEL_HARDENING.md).

Private evidence: `post-deploy-30min.json`, `post-deploy-30min-comparisons.json`,
`baseline-immediate-predeploy-30min.json`, provider-duration/installation samples,
and `post-deploy-five-minute-trend.json` under
`exports/pixel-hardening-20260917/`.

## Resolver reliability and operational checks (October 24)

The browser collector, cookies, provider settings, capture schema and public API
contract are unchanged. These changes run on the host. The existing five-minute
resolver cron and 03:17 UTC history cron keep their schedules and shared flock.

Routine calls to `scripts/run_identity_enrich.sh --since-minutes 30` now resume
from `/var/lib/rktad-identity/progress.json`. That directory is private (0700),
and its operational JSON files are 0600 on the root filesystem. Each source scan
has a fixed UTC lower bound and exclusive upper bound, with a 30-minute overlap
and two-minute maturity allowance. The cursor advances by at most 30 minutes
after all candidates are either synchronously saved or skipped because their
existing result is reusable. A run starts at most twelve windows and stops
starting new ones after four minutes; active work finishes. Later cron runs
resume any remaining backlog. File and directory fsync precede successful state
publication.

Write failures, truncated source responses and invalid/unaccounted candidates do
not advance the failed window. Restart repeats its existing immutable result IDs.
Persisted semantic `error` results remain visible and keep the existing history
retry policy; they do not indefinitely block later windows. Missing, corrupt or
future progress fails closed. Deployment explicitly initialized an older audited
recovery boundary; production does not silently bootstrap a missing checkpoint.
Do not reset the cursor to the current time after a failure.

The history job can still delay incremental work while holding the shared lock.
The fix prevents that delay from leaving an unprocessed time gap afterward; it
does not make the history job preemptible. The nightly pass also remains the
safety sweep for replayed observations older than the 30-minute overlap and for
normal not-found retries. Source UPDATE/DELETE reconciliation is unchanged.

Manual `--backfill`, `--limit`, `--refresh`, `--dry-run` and explicit
`--start UTC --end UTC` calls retain separate behavior and never automatically
advance routine progress. A supplied `--checkpoint` cannot be combined with
those modes. Always use the locked wrapper for production runs.

`/var/lib/rktad-identity/health.json` records running, caught-up, catching-up or
failed status and counters, without emails or identifiers. It updates during
work. `scripts/identity_health.mjs` is appended to the existing five-minute
leg-health job, whose output remains `logs/leg-health.log`. It checks:

- Cursor lag over 20 minutes, stale worker status, failed runs and probe errors.
- A rotating 128-key sample of valid observations aged 20 minutes to 24 hours,
  using the existing catchup reader and bounded 64-key result reads. Sample
  missing counts are not a full backlog total; a zero sample is not proof of
  historical completeness.
- Recent downstream `intent_api_ro` identity-read errors, including scan limits.
- Provider error increases and hash-yield declines, globally and per installation,
  against the same mature 30-minute UTC window on the previous day. Both cohorts
  need at least 100 starts, a ten-percentage-point change and separated descriptive
  Wilson intervals. Error increases also need 1.5 times the previous error rate;
  yield decreases need at least a 20% relative decline.

Flags must appear on two consecutive checks; recovery clears the counter, and
state older than ten minutes cannot confirm a new incident. These are descriptive
comparisons, not causal claims. No external webhook or recipient was added.
Existing broad leg-health thresholds and rollout comparisons remain enabled.

Read-only preview, with the existing monitor environment loaded:

```bash
node scripts/identity_health.mjs --no-state
```

Checkpoint and health files are rebuildable operational state, not new backups of
raw observations or identity results. The company-only backup does not acquire
identity coverage. Retain an older verified recovery boundary when reconstructing
lost progress. Rollback code and wrappers together under the resolver lock using
`backups/identity-reliability-20261024/before/`; do not restore old database data
over newer results, and do not truncate a running shell script in place.

## Downstream reader: tested helper, separate deployment

`src/identity-reader-batches.mjs` supplies a connection-independent ESM helper for
the external reader. It deduplicates composite `(source,source_result_id)` keys,
reads at most 64 keys per query with at most two active batches, and halves a
batch on ClickHouse code 307 down to a bounded minimum. It rejects unexpected,
duplicate, partial or malformed result sets and returns no partial success.
Authentication and other errors propagate without broad automatic retry.

The caller must keep `FINAL`, use its existing authentication and query limits,
reject HTTP and streaming ClickHouse errors, persist every returned result, and
advance its delivery cursor only after the complete group succeeds. A transport
that accepts a partial HTTP200 response as success is not made safe by batching.

```js
import { readIdentityBatches } from './identity-reader-batches.mjs';

const rows = await readIdentityBatches(keys, async (_batch, predicate) => {
  // Use the existing trusted projection and table, not user-supplied SQL.
  return existingCheckedQuery(`
    SELECT source, source_result_id, /* existing required fields */ status
    FROM pixel.identity_results_v1 FINAL PREWHERE ${predicate}
  `);
});
await persistResults(rows);
await advanceCursor(nextCursor); // only after every batch and destination write succeeds
```

One real previously failing 1,000-key request returned all 1,000 results through
this helper in sixteen queries, at most two concurrent, while enforcing the
existing 4-GiB per-query cap. This is a correctness check, not a throughput SLA.
The external VPS refused SSH during this rollout; this helper is prepared and
tested here, but is not represented as deployed to that consumer.
