# Identity pixel optimisation checks, 14 December 2026

All times are UTC. Check `DEPLOYMENT.txt` and `docs/HANDOFF.md` for what actually
ran. A built image or a passing test does not mean a service was replaced.
The private measurements are under `migration/optimization-20261214/` on the host.

## What was measured

| Workload | Original | Candidate | Equality or safety check |
| --- | ---: | ---: | --- |
| 160 periodic guard writes per image, p95 | 10.20 ms | 0.95 ms | Zero periodic syncs, all six audit syncs retained in each audit trial |
| Consumer monitor, 12 paired reads with both query caches off, median | 52.24 MB and 107 ms | 46.4 KB and 5.8 ms | Same failure count, scan-limit count and last failure in every window |
| Replay of 2,000 IDs, four paired database reads, median | 3.10 GB and 1.77 s | 1.64 GB and 0.85 s | All three completion flags matched for 8,000 IDs |
| Replay via HTTP on four closed journal samples, median | 1.88 s | 0.96 s | 8,000 complete statuses, including 533 blocked requests |
| Page metadata, SQL from the two worker images, median | 18.39 GB and 11.08 s | 7.12 GB and 0.82 s | All five fields agreed for 9,180 keys across 210, 320, 4,150 and 4,500-key batches |

Read volumes above are logical decimal bytes. Database timings are elapsed time
reported by ClickHouse. The replay HTTP test includes client time. All database
comparisons used the dedicated server with bounded reads. The metadata test
kept the same all-history view, exact site plus page key, loader preference and
bot policy. Only the local filter-order settings changed. The new query consumed
10.1 CPU seconds in user mode across the four batches, down from 147.4.

### Capture and guard

The guard writes a replaceable heartbeat every 15 seconds. Audit reports and
audit outcomes still use durable atomic replacement. The 432 refusal probes
and two browser controls passed before and after the change. The timing trial
ran on a separate test filesystem.

Origin timings include successful loader GETs and identity POSTs in adjacent
ten-minute windows. No 5xx was observed in those windows.

| Start | Successful responses | Over 1 s | p95 | p99 |
| --- | ---: | ---: | ---: | ---: |
| 12:14:10, original | 5,987 | 506 (8.45%) | 2,588 ms | 3,440 ms |
| 12:24:26, new guard | 6,579 | 249 (3.78%) | 175 ms | 3,167 ms |
| 12:36:40, new guard during database checks | 6,134 | 288 (4.70%) | 547 ms | 3,537 ms |
| 13:02:21, new guard during normal backup and checks | 8,700 | 320 (3.68%) | 108 ms | 3,725 ms |

Traffic and shared storage activity varied. The live comparison is observational.
Over the 45 minutes on either side of the change, slow responses fell from
2,421 out of 34,238 (7.07%) to 877 out of 32,261 (2.72%). Among loaders alone,
the rates were 9.46% and 4.43%. Status-zero counts fell from 64 to 32. The
middle 95% of 5,000 resampled differences using five-minute blocks ran from
−7.51 to +0.18 percentage points. These intervals include time with other
disk and database activity and cannot isolate the effect of this change.

I extended the comparison to a full hour on each side of 12:24:17. Responses over one
second fell from 2,948 of 41,715 to 1,297 of 43,453. The p99 fell
from 3.52 to 3.34 seconds. There were 115 versus 46 status-zero entries and
zero 5xx responses. All 13,489 successful loader GETs in those windows matched
capture records by request ID. Among geo-enabled responses, 490 of 5,129 took
over one second before the change, versus 247 of 5,328 afterwards. The p95
went from 2.09 to 0.89 seconds. All 737 slow geo-enabled loaders spent over
90% of elapsed time after the body read. The first hourly guard audit passed
again at 13:24:17 with 432 refusals and two browser controls.

As an association check, I selected geo-enabled pages with a valid installation,
a decoded page ID, one distinct loader and at most one nonempty browser ID.
Across the 72 installations with at least five such pages in both hours, there
were 4,938 eligible pages in the second hour. Weighting the first hour by that
installation mix, a provider health event appeared within 120 seconds for
92.07% versus 92.33%. A nonempty provider hash appeared for 33.80% versus
39.27%. Visitor mix also changes within each installation. These figures
cannot establish a change in identified people or leads.

The long tail remained associated with a blocked append on the project filesystem.
In a separate network-isolated test of the capture image, each of six simultaneous
writers produced identical bytes for 4,800 synthetic records. Holding the journal
open, preallocating space and overwriting a fixed region all left 231 queued
writes above one second, exactly as with the original writer. A different
filesystem had zero. The host root disk has other uses and limited space.
Capture, replay offsets and raw log retention stayed on the original filesystem.

I also replayed 21,421 arrival times from 12:32–13:02 through the existing
capture image's live database queue with a simulated clock, synthetic records
and measured per-table insert durations. A two-second flush timer cut the
number of raw inserts from 1,403 to 781 but raised the 95th percentile of
database acknowledgement time from 1.11 to 2.09 seconds. Three seconds gave
542 inserts and 3.07 seconds. No records were deferred. This model does not
measure database throughput under the new batch sizes. The deployed timer
stays at one second to preserve freshness.

### Replay and monitoring

`INGEST_STATUS_PREFETCH=1` lets normal forward replay combine status reads for
up to four 500-record batches with unique UUIDs inside the 16 MiB buffer. Writes
and checkpoint commits remain in order at the same boundaries. A later batch
refreshes incomplete live IDs. Bot-only journal entries have no concurrent live
writer. Repeated IDs, non-UUIDs, retries and payload backfills use the smaller
reads. A failed status read cannot advance progress.

The consumer health view reads exception rows before examining text and covers
the page and person lookups. The standalone reader helper recognises both
row and byte limits. Downstream applications must use that helper themselves.
The alert thresholds and the five-minute monitor schedule are unchanged.
The first ten live reads after the update had a median of 35,496 bytes and
27 ms. The 13 reads in the prior hour had a median of 36,198,108 bytes and
244 ms. All completed successfully.

### Daily profile lookups

The profile experiments apply only to the scheduled observation sweep with
`--refresh-unmatched`. Incremental processing, explicit refreshes and requested
recovery jobs retain their normal profile reads. The resolver still performs
the MD5 bridge, applicable fallbacks, company and tenant lookups, page association,
result comparison, publication and check acknowledgements. Forced refreshes
can omit the old check timestamp and revision because neither controls that
decision. They still read the current result version.

I compared the old and candidate images on 288 combinations of result status,
profile ID, prior check date, revision and refresh mode. Both skipped the same
30 records and made identical publication decisions for unchanged and changed
rows. The 72 ordinary incremental cases kept their check reads. The other
216 cases omitted them.

#### Rejected experiment with missing keys

The worker will continue to look up all possible misses on the daily sweep.
The offline list of absent keys was tested with an exact checksum, resolver
revision and physical graph fingerprint. The 15 November timing failed the
release criterion. This feature has no live setting, volume or recurring job.

A result without a profile ID can have a matching profile. On 14 December,
557,456 of 936,951 distinct candidate hashes appeared in the primary source,
and the same 557,456 appeared in the supplement. Only the remaining 379,495
qualified as absent. The two read-only probes took about 31 minutes in total
and read 228.1 GB from storage on this host. Each included 128 known matches,
a separate comparison of all inputs, counts of actual input and output in
the probe, and fail-on-overflow limits. The private file occupied 12,143,916
bytes. The candidate image checked membership for every entry.

The private runner read from the dedicated database with both query caches off.
It compared keyed digests of the full projections in the database, including
the effective rows, and ran the candidate logic in a network-isolated container.
Times here sum the measured queries, generation checks on the optimised path
and client-side filtering. They are separate from the parallel production jobs.

- A stress test deliberately favoured misses, with 512 proven misses and 32
  positive controls per batch. All four batches matched. Median elapsed time
  fell from 9.59 to 1.00 seconds.
- Four historical samples had 768 distinct no-ID hashes each from 28 October,
  15 November, 9 December and 13 December. All returned the same 1,895 rows
  per source. Logical reads fell from 22.04 to 16.31 GB, processor time from
  172.1 to 131.5 seconds and elapsed time from 99.89 to 81.95 seconds in total.
  The second query in each pair benefited from filesystem cache. Two individual
  timings favoured each path. This led to the repeated comparisons below.
- In the first two warmed pairs per date, the candidate took 57.65 seconds
  overall versus 57.34 originally. The median favoured the candidate slightly.
  I added six more pairs per date and retained the first two pairs. The release
  required faster total and median times per date and at least 5% lower time
  and CPU overall. The 15 November sample took 65.55 seconds with filtering
  versus 57.15 seconds without it. This 14.7% slowdown ruled it out. Across
  all 32 warmed pairs, logical reads fell from 176.30 to 130.47 GB, while
  elapsed time rose from 234.12 to 235.37 seconds. CPU time fell just 3.27%.
  I removed the temporary list after completing the comparisons.

#### Repeating exact matches across pages

- To test reuse independently, I sampled one hash bucket out of 14 in each
  of four consecutive 10,000-result pages on 28 October and 18 November.
  The comparison used the absence proof on both sides. Reuse eliminated
  242 of 861 lookups per source, with identical effective values. The first
  comparison went from 33.26 to 30.73 seconds. Repeating each page warm in
  both orders took 32.42 versus 25.96 seconds overall. Logical bytes fell
  from 15.69 to 11.31 GB and processor time from 58.38 to 45.05 seconds.
  Both dates improved. The test used row digests padded for the size limit.
  It does not measure live page rates or disk savings on its own.
- The final comparison used the original worker and a new candidate that
  reads **every possible miss**. Both orders were tested on the same eight
  pages. All projected values matched. Elapsed time across the two orders
  fell from 19.21 to 17.26 seconds on the first date and from 17.20 to
  13.32 seconds on the second. The first page had no reusable keys. Its
  overhead is included.

| Both orders, all pages | Original | Match reuse |
| --- | ---: | ---: |
| Keys requested per source | 2,782 | 2,298 |
| Logical read volume | 21.64 GB | 17.31 GB |
| Database CPU, including the candidate's 32 generation checks | 66.29 s | 54.46 s |
| Elapsed time, including generation checks and client filtering | 36.41 s | 30.58 s |
| OS reads during these warmed tests | 41 MB | 148 MB |

The final candidate passed the requirement of lower elapsed time on both
dates and at least 5% less total CPU and time. Physical reads in this warmed
sample rose by 107 MB. Cache residency varied, so the production comparison
measures actual disk activity separately.

#### Scope and failure handling

`IDENTITY_DAILY_PROFILE_REUSE=1` permits reuse within a single short-lived
scheduled daily resolver process. A SHA-256 key needs exactly one best
primary row and one supplement row under the two expected source definitions.
The first primary result still wins. A second row from either source excludes
the key from reuse. The in-memory map holds at most 10,000 pairs and 16 MiB
of serialized data. The next invocation starts empty.

The resolver reads `pixel.identity_profile_generation_v1` before and after
the profile queries. The single fingerprint covers the view and physical
table definitions, active parts and checksums. Pending mutations or ongoing
merges make it unavailable. A missing, invalid or changed fingerprint clears
the cache and triggers a full lookup, with reuse disabled for the rest of that
invocation. A failed profile read still fails the job. The last acknowledged
page reports `graph_reused` and, on this fallback, `graph_pair_fallback`.
No extra disk state or post-restore cache build is needed.

## Measuring the production worker

The original worker completed 103 daily slices, 35 incremental jobs and
36 replay jobs in the 09:10–12:10 window. Matching job start and finish times
to database query logs gave the following reference measurements.

| Work | Elapsed | Logical reads | Database CPU |
| --- | ---: | ---: | ---: |
| Daily, per 10,000 observations | 44.43 s | 50.33 GB | 302.08 s |
| Incremental, per complete job | 4.52 s | 9.24 GB | 27.84 s |
| Replay, per 10,000 records | 24.88 s | 15.51 GB | 41.46 s |

Database CPU includes system and user time for SELECTs in the job windows,
summed across threads. Replay counts only status reads. Very small monitoring
reads by the same accounts can overlap a job. Daily elapsed time counts the
running jobs, including time spent waiting for writes. Wall time also includes
gaps for scheduling and incremental work.

I checked each job independently against the database's successful insert
log. The original 244 pages covered 2,337,693 observations with 1,007,091
resolution checks acknowledged. Of 103,311 replay records, 94,142 already
had all three completion flags. The remaining 9,169 had acknowledged status
writes. No job had a count mismatch.

For a comparison on the same input, I saved the 13 December job times and
page counts. Both sweeps use the same start, page size and historical window
boundaries. On pages 2–698 before the worker change, the two days had
identical counts for all 6,689,308 observations and both success and miss
totals. The original worker took 43.73 and 43.06 seconds per 10,000 on
these dates. Comparisons use whole jobs that share page boundaries, with
the previous day's last partial window excluded.

### Timing and the shared filesystem

For each daily page I paired the 60-second, two-thread observation read with
its acknowledged resolution checks. I measured the gap from the last successful
check write to the next page read, or to the job ending. The gap includes the
durable checkpoint and housekeeping. It is an upper bound on the time spent
saving progress. The two graph reads and page metadata run concurrently, so
adding their individual query times overstates the elapsed time.

Before rollout, on the same pages 763–841, the original worker ran on
both days. The 765,872 observations gave identical outcomes. Between 13 and 14
December, elapsed time rose from 48.45 to 51.67 seconds per 10,000 (+6.6%),
even though logical reads changed by less than 0.2%. On pages 521–695 the
same day's time fell by 7.9%. Background activity varies over the day.

The first complete comparison after rollout, pages 872–892, had 203,146
observations and 87,354 matching checks. The new worker used 17.6% less
database CPU and 37.3% fewer logical bytes. Running time increased 7.7%.
Of 21 pages, 19 waited over a second after acknowledgement, compared with
zero on 13 December. This part took 89.27 seconds versus 0.92 seconds.
Subtracting the gap gives 36.97 versus 38.24 seconds per page. All headline elapsed
comparisons include that time.

These waits predate the change. On 13 December the average gap reached
5.43 seconds in the 10:00 hour and 9.65 seconds in the 15:00 hour. On 14
December it averaged 0.34 seconds in the 10:00 hour and 2.06 seconds in the
first 49 pages measured in the 13:00 hour. No durability or per-page checkpoint
guarantee was relaxed.

### First hour with worker 1.2.13

From 14:04:19 to 15:04:19, origin requests remained affected by the shared
filesystem. The adjacent hours used the same guard, capture and browser code.

| Measurement | Before | After |
| --- | ---: | ---: |
| Successful responses | 48,509 | 56,038 |
| Successful responses over one second | 2,409 (4.97%) | 3,914 (6.98%) |
| Response time, p95 | 0.97 s | 2.34 s |
| Response time, p99 | 3.97 s | 3.81 s |
| Status zero | 93 | 196 |
| 5xx | 0 | 0 |
| Geo-enabled loaders over one second | 441 / 5,921 | 825 / 7,261 |

All 15,766 successful loader requests in these windows matched captured
request IDs. Of the 24,072 successful responses observed from 14:23:10 to
14:48:10, 1,507 took over a second. Of these, 1,471 overlapped a capture
thread waiting for the filesystem journal, 1,094 also overlapped a worker
thread waiting for a commit and 891 coincided with the daily checkpoint file
or a directory sync. Wait channels were sampled every 100 ms. Timing alone
does not identify which process caused a lock.

Among 90 installations with comparable samples in both hours, a health event
arrived within 120 seconds on 92.83% of pages before the rollout, weighted by
the later mix, versus 85.10% after. The corresponding provider hash rates were
44.80% and 40.30%. A single installation and user-agent combination accounted
for 498 pages from 14:04:52 to 14:21:31 with no follow-up events. Of those,
401 loaders completed in under 100 ms. No such pages occurred in the prior
hour. Nothing was blocked or excluded from the live monitor on this basis.

To check sensitivity to the device mix, I repeated the comparison within each
installation and device class, using at least five pages per group on both
sides. Across 135 matched groups with 5,181 pages after rollout, the health
rates were 93.27% and 93.07%. Hash rates were 43.29% and 44.35%. These
different samples cannot establish a provider or identification improvement.

In the same adjacent hours, the dedicated ClickHouse recorded 24.9% less CPU
and 4.0% fewer physical bytes read across all SELECT and INSERT statements.
The resolver and source accounts reported 15.9% less CPU and 6.5% more
physical reads while processing more work. Other queries, including diagnostics,
varied. Use the same-page comparison to assess worker efficiency.

### Three-hour capture and provider checks

The comparison from 14:04:19 to 17:04:19 changes depending on the baseline.
The earlier three hours on 14 December include the guard deployment. The
previous day had much longer filesystem waits. These are elapsed times for
successful loader and identity responses at the origin.

| Window | Successful | Over 1 second | p95 | p99 | Status zero |
| --- | ---: | ---: | ---: | ---: | ---: |
| 13 Dec, same clock hours | 164,585 | 27.87% | 8.28 s | 15.52 s | 4,875 |
| 14 Dec, immediately before worker | 129,097 | 4.95% | 0.97 s | 3.63 s | 306 |
| 14 Dec, after worker | 181,199 | 5.90% | 1.77 s | 3.93 s | 533 |

No 5xx occurred in these windows. All 46,577 successful loaders in the two
14 December windows matched captured requests. Among 278 groups matched on
installation and device class, covering 18,670 pages after the rollout, the
weighted health-event rate was 92.39% before and 93.03% after. The rate
with a provider hash was 39.29% before and 45.09% after. Visitor mix and
shared disk activity prevent attributing these changes to the deployment.

The monitor reported a global FXF yield drop for the 30-minute window ending
at 17:02. Successful runs fell from 1,169 of 3,758 the previous day (31.11%)
to 613 of 3,442 (17.81%). Empty outcomes rose from 57.66% to 72.78%.
Missing outcomes fell from 4.34% to 1.77%. In the baseline, one installation
and device group accounted for 552 successes from only four distinct browser
IDs. Without that same group on both days, success rates were 19.57% and
17.95%. This is a sensitivity check only. The actual monitor retained all
runs, reported the alert and no longer showed it at 17:09.

### Rejected checkpoint experiment

The daily checkpoint still uses a full file sync before atomic rename and a
directory sync afterwards. I tested preparing a private 4 KiB file in advance,
synchronising the finished data, then renaming and syncing both file and
directory. The prototype reduced journal commits in an isolated test. It also
changed the outcome of an injected file sync failure. Readers could see the new
checkpoint while the writer reported failure. The deployed sequence kept the
previous checkpoint in that case.

Restoring the original sync order cost two journal transactions on every one
of 80 attempts per method on the separate test filesystem. The p95 went from
1.06 to 1.14 ms. I kept the original checkpoint implementation. No reserve
files or temporary state were installed.

## Completed sweep and live verification

The 14 December sweep started at 03:21:37 and finished at 20:03:19. The old
worker ran through page 871. Worker 1.2.13 continued at page 872. Across both
versions there were 1,395 pages, 13,403,301 observations, 5,842,582 rechecks
and no invalid rows, resolution errors or changed results. Unchanged results
retain their existing publication. Each recheck still needs a successful write.

The 524 pages after rollout covered 5,035,498 observations. I checked every
page against progress, and every completed job against successful database
writes. All 2,189,344 checks reconciled in 207 jobs. Of these, 1,577,910 were
successful and 611,434 had no match. The worker reused 145,525 exact pairs
on 317 pages. All 1,048 generation reads succeeded, with no fallbacks.
No replay offset went backwards or acquired a pending range.

### Same historical work

For the overlap I compared digests of the full observation SQL in the database
query log, including each window and cursor. Pages 872–1,381 had identical
statements, observation counts and recheck counts on both days. The two
sweeps covered different inputs from page 1,382. The window that started
at 20:59:27 on 12 December ended at 03:18 on 13 December for the older run
(32,721 observations) and at 20:59 for the newer run (93,972 observations).
I excluded that entire window and any jobs crossing into it. This left 84
groups of complete jobs with the same page boundaries, pages 872–1,379.

Each group matched on observations, rechecks, successes, misses, skips,
changed results and errors. The comparison covers 4,888,650 observations
and 2,123,461 checks, of which 1,531,591 succeeded and 591,870 had no match.
This checks counts and inputs. The separate paired tests above compare
individual projected values.

| Metric across the 84 groups | 13 Dec | 14 Dec | Reduction | Groups improved |
| --- | ---: | ---: | ---: | ---: |
| Active job time per 10,000 observations | 49.44 s | 39.86 s | 19.38% | 70 |
| Database SELECT CPU per 10,000 | 260.37 s | 203.51 s | 21.84% | 84 |
| Logical reads per 10,000 | 44.61 GB | 27.38 GB | 38.63% | 84 |
| OS reads per 10,000 | 12.79 GB | 12.47 GB | 2.54% | 68 |

The jobs took 24,167 versus 19,485 seconds of running time, a difference of
78 minutes. Wall time including gaps was 8.04 versus 5.81 hours. The elapsed
difference includes variation in disk waits. Excluding the entire interval
after the last acknowledgement on each page, averages were 38.89 versus
34.05 seconds per page. In 2,500 paired resamples of three adjacent groups
with wraparound, the middle 95% of active time reductions spanned 14.08%
to 24.46%. This describes variation within these two runs. It cannot isolate
the deployment from differences in activity on the host.

### Incremental processing and replay

From rollout to the end of the daily run, 70 completed incremental windows
processed 39,536 new results. Database parts reconciled per job for results,
changes, page lookups and rechecks, with 22,487 person lookup rows and 70
publication commits. All 72 replay jobs succeeded. Of 393,304 records, 375,790
already had complete statuses. All 17,514 others had acknowledged status
writes. The 915 original replay files retained their offsets or advanced.

I matched 49 single-batch incremental jobs with distinct earlier jobs within
10% of page keys, 15% of returned profiles and 20% of prior checks. Metadata
reads were faster and used less CPU in all 49. Mean query time fell from
3.60 to 0.38 seconds and mean logical reads from 12.87 to 4.86 GB. Metadata
runs alongside the graph queries. Only 27 of 49 whole jobs finished faster.
Median job time was 20.88 versus 18.18 seconds.

With controls restricted to earlier on 14 December, only 11 jobs matched.
Mean job time rose from 8.33 to 16.04 seconds. For these pairs the time from
the end of the parallel lookups to the result insert, the gap from publication
commit to the check insert, and the time after the last check together rose
from 1.70 to 8.10 seconds. Those intervals include further lookups and durable
file writes. They do not measure disk wait alone.

I matched 54 replay jobs to distinct earlier jobs within 10% of volume and
20% of the number needing status writes, with a 100-record floor for the
second tolerance. Each side is normalised to 10,000 records.

| Replay metric | Earlier | New worker |
| --- | ---: | ---: |
| Active time | 26.37 s | 13.20 s |
| Database CPU for status reads | 22.78 s | 16.82 s |
| Logical reads | 15.19 GB | 8.67 GB |
| OS reads | 0.657 GB | 0.873 GB |

The 17 same-day pairs also showed higher OS reads (0.922 to 1.065 GB)
and a smaller timing gain (16.89 to 15.83 seconds). Physical reads depend
on cache residency. In the four controlled replay pairs with the same
8,000 IDs, total CPU fell from 15.00 to 6.85 seconds. Both sides mostly
read from cache, with 41 MB and 2 MB of OS reads respectively. Those tests
could not establish a general reduction in disk reads.

### Six hours of origin traffic

Successful loader and identity responses varied considerably across windows
of equal length. The two adjacent windows had very different traffic volumes.
The earlier one also includes the previous guard. There were no 5xx responses
in any of these samples.

| Six-hour window | Successful | Over one second | p95 | p99 | Status zero |
| --- | ---: | ---: | ---: | ---: | ---: |
| 13 Dec from 14:04:19 | 352,263 | 30.94% | 10.01 s | 19.54 s | 13,209 |
| 14 Dec from 08:04:19 | 207,665 | 3.43% | 0.08 s | 3.26 s | 415 |
| 14 Dec from 14:04:19 | 377,887 | 7.93% | 3.01 s | 4.39 s | 1,385 |

The slower tail relative to the preceding hours is real. So is the improvement
against the same hours the previous day. The worker comparisons do not prove
a capture latency change. Capture code, storage, browser behaviour and provider
alerts were left unchanged.

I checked the two adjacent 14 December windows against the raw capture table.
All 585,552 successful responses had a matching request ID and HTTP method,
including 89,293 loader requests and 496,259 identity posts. There were no
unreadable origin log lines. This checks delivery into capture for successful
requests. It cannot count visits that never reached the origin.

At 20:19 UTC the monitor confirmed a site-specific LI yield alert for the
30 minutes ending at 20:17. At that site there were 186 successes in 948
starts (19.62%), versus 258 in 754 starts at the same time the day before
(34.22%). Windows accounted for 592 versus 231 starts. Within that device
class, empty outcomes rose from 21 to 243. Across all sites LI success was
32.21% versus 22.67% the day before. This explains why the alert is scoped
to one site. It does not establish a cause. No traffic or alert was excluded.

### Direct disk reads rejected

After the scheduled sweep finished, I tested a query-local direct I/O setting
using only bounded SELECTs. For each of two historical dates I took consecutive
10,000-result pages, excluded repeated exact matches as the daily worker does
and compared the two graph projections in parallel. Each method went first
on one date. I checked the reference before and after the reads and compared
digests of every projected field, including row order for duplicate keys.
The comparison used external key tables, four threads per projection and no
query or condition cache. I left the shared filesystem cache untouched.

| Pair of methods | Keys per source | Regular reads | Direct I/O | OS reads, regular → direct |
| --- | ---: | ---: | ---: | ---: |
| Four full pages, 5 December and 24 October | 8,726 | 184.50 s | 53.44 s | 80.78 → 46.06 GB |
| Repeat of the first December page several minutes later | 2,055 | 29.64 s | 11.78 s | 12.71 → 11.19 GB |
| First page from each date immediately after a regular read | 4,768 | 12.05 s | 28.13 s | 0.90 → 25.85 GB |

Times sum the longer of each pair of concurrent database queries. The four
initial pages matched on all 5,117 positive keys. Database CPU fell from
1,079.28 to 197.34 seconds. On the two immediately repeated pages the data
again agreed, but CPU rose from 71.90 to 100.84 seconds. The December page
took 4.96 versus 11.73 seconds and October took 7.09 versus 16.40 seconds.
Both test orders showed the slowdown when data was already in memory.
Neither a server setting nor a worker setting was changed.

### Final checks

The selected source passed 207 Node tests and 35 Python unit tests. I also
ran the isolated reader-bridge integration check with a missing backend,
initial connection, replacement backend and proxy restart. The test cleaned
up its own containers and network. All eight live service IDs were unchanged.
I checked the worker and guard files byte for byte against the running
containers and verified that their image digests match the release record.

The 20:09 operational backup passed download verification, and raw processing
and retention finished at 20:10. All 21 file bind mounts matched the host.
At 20:20 all 74 completed incremental windows since rollout had reconciled
42,131 results. All 76 replay jobs covered 418,707 records, including 18,425
acknowledged status writes. No replay ranges or publications were pending.
The monitor sample had no unresolved or erroneous results and no consumer
read failures.

## Recovery checks

The actual bootstrap entrypoint ran three times in a disposable, isolated
ClickHouse of the production version. An old account script, an updated render
and a repeated run each yielded all 10,000 synthetic IDs through both lookup
paths. Only the intended accounts could read the new objects. The page and
person materialized views receive new inserts. For a database that already
contains results and lacks the indexes, follow `docs/RESULT_LOOKUPS.md` for
seeding and validation. A separate 20,000-ID fixture and deliberate failures
verified the reader limits and the view rollback.

The private bootstrap script on an existing host may predate the new grants.
The initializer applies `deploy/identity-read-grants.sql` after account creation
and fresh provisioning includes the same three scoped SELECTs. Never rerun
the entire initializer on a live installation just to install this change.
The checks here do not certify a complete recovery from remote backups.
