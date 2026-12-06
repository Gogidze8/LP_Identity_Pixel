# Provider identities and failures — December 5, 2026

Window: **November 20, 2026 10:32:12 through December 5, 2026 21:30:00 UTC**. November 20 was the last infrastructure deployment before this work; browser/capture/worker code was last deployed November 11. This is a since-deployment description, not evidence that the infrastructure change caused provider changes.

## Identity results

Provider success below means a received positive provider response. A resolved profile is a distinct latest `profile_pid_all` reached through a captured valid hash. These are different stages and denominators; profile IDs are not independently verified unique people.

| Provider | Received starts | Positive responses | Error rate | Distinct resolved profile IDs | Identified cookies | Cookies with 2+ profiles |
|---|---:|---:|---:|---:|---:|---:|
| LI | 2,431,970 | 513,935 (21.13%) | 20.88% | 57,553 | 61,290 | 576 (0.94%) |
| FXF | 2,410,673 | 398,542 (16.53%) | 9.66% | 83,061 | 105,522 | 260 (0.25%) |
| TD | 2,396,503 | 592,332 (24.72%) | 17.50% | 88,967 | 140,611 | 1,874 (1.33%) |

Combining providers yields **31,150 / 251,313 identified cookies with multiple profile IDs (12.39%)**. In 28,525 of those cases (**91.57%**), no individual provider returned multiple profiles for that cookie: the conflict exists only between providers. TD has the highest within-provider multi-profile-cookie rate in this window; FXF has the lowest.

For browser/page keys, LI had 10 multi-profile keys out of 256,994 identified keys. FXF had zero out of 288,556; TD had zero out of 326,973. Combined providers produced multiple profiles on 101,836 / 667,271 identified browser/page keys (**15.26%**).

| Pair | Browser/page keys both identified | Same profile present | Agreement rate |
|---|---:|---:|---:|
| LI + FXF | 53,749 | 7,739 | 14.40% |
| LI + TD | 126,459 | 86,117 | 68.10% |
| FXF + TD | 54,411 | 7,890 | 14.50% |

When LI and TD agreed and FXF also returned a profile, FXF disagreed on **16,859 / 21,520 keys (78.34%)**. This makes FXF disagreement a review priority; it does not establish that LI/TD are correct or FXF is wrong. Different reference profiles can also represent the same real person.

Of all identified browser/page keys, 491,386 had only one identifying provider; 92,424 had agreement from at least two providers; 83,461 had multiple identifying providers without any profile agreement. A single displayed identity should retain its confidence and alternatives: use independently verified first-party identity when available, then corroboration, and keep unresolved conflicts explicit. Store one chosen session association instead of copying the same session onto every candidate profile. Job title is not evidence of who visited. The current resolver emits `confidence: null`; it does not supply a calibrated visitor-confidence score. No identity-selection policy was changed in this task.

## HEM-to-profile coverage follow-up

For the same November 20 10:32:12–December 5 21:30 UTC observation window,
deduplicating valid captured HEM values across visits and using latest resolution:

| Provider | Hash type | Distinct received HEMs | Matched to profile ID | Match rate |
|---|---|---:|---:|---:|
| LI | MD5 | 112,310 | 57,558 | 51.25% |
| LI | SHA256 | 114,744 | 57,566 | 50.17% |
| FXF | MD5 | 121,054 | 83,074 | 68.63% |
| TD | MD5 | 164,835 | 89,023 | 54.01% |

A match requires status `success` and a nonempty `profile_pid_all`. A successful
resolver response can contain email/fallback enrichment without a profile ID;
those rows are excluded from profile matches. FXF, for example, has 31,439 distinct
HEMs with successful resolution but no profile ID. Its broader success rate is
94.60%, whereas actual profile-ID coverage is 68.63%. These rates measure database
coverage, not whether the profile is the actual visitor. MD5 and SHA256 may encode
the same email, so LI's hash-type counts must not be added as unique emails/people.
No observed HEMs lacked result rows or had only errors; no HEM had both profile and
not-found outcomes in this extraction. Counts reconcile across profile matches,
success without profile, and not-found. SQL and aggregates are in private
`migration/provider-review-20261205/hem-match-rate.sql`, `hem-match-rate.jsonl`, and
`hem-match-summary.json`. No raw HEM values were exported by this query.

## Concrete browser failures reproduced

In December 3–5 telemetry (December 5 ending 21:30 UTC):

- **qualitycontroldispensary.com / TD:** 2,654 errors from 2,659 starts (99.81%). A real Chromium visit reproduced a `connect-src` security-policy violation for `alocdn.com`, followed by the same fetch-failure telemetry. LI and FXF completed with empty responses in that test.
- **dankley.com:** LI errored on 2,091 / 2,096 starts (99.76%); FXF on 2,092 / 2,095 (99.86%). Chromium reproduced policy blocks for LI `script-src-elem` at `b-code.liadm.com`, FXF `connect-src` at `a.usbrowserspeed.com`, and TD `connect-src` at `alocdn.com`. All three legs produced errors.
- **lindas.com:** LI 31,531 / 101,641 starts (31.02%), mostly script-load failures; TD 31,301 / 101,424 (30.86%), mostly fetch failures. A controlled visit loaded all providers successfully with our LI publisher 72731 alongside namespaced competing tags. This does not reproduce a competitor conflict or explain every customer-browser failure.
- **mightygenerators.com / LI:** 2,643 / 2,866 errors (92.22%), mainly generic resolve failures. The controlled visit succeeded with an empty result and publisher 72731; the underlying production cause remains unproven.
- **fabricdepot.com:** roughly one third of LI start cohorts lacked a terminal report. A separate run-level check found 7,573 runs with all three starts and no terminal reports, plus 6,768 runs with only one or two observed starts and no terminals. This suggests a common delivery/lifecycle problem worth measuring, rather than automatically assigning every absence to a provider. Navigation, unload and request-delivery loss are not distinguishable from existing telemetry.

The directly actionable site fixes are to add the observed provider origins to the affected sites’ existing script/connect policies, using provider-approved endpoints and then retesting the complete flow. LI may expose additional required endpoints once its script is permitted. These are customer-site policy changes; no website security policy or production provider behavior was changed here. Loading the pixel earlier cannot override these blocks.

The browser tests served the current identity script locally when requested and intercepted identity collector posts, so diagnostic events did not enter production data. They are headless tests from this VPS and are not estimates of customer-browser success rates. Boattest and VistaShares had high earlier error rates but no observed cohorts after November 23 and November 27 respectively; current visits did not request the identity child script. They should not be presented as current high-volume incidents.

## Error trends and resolver failures

Comparing complete seven-day blocks (November 21–27 versus November 28–December 4):

| Provider | Error rate, first → last week | Positive-response rate, first → last week |
|---|---:|---:|
| LI | 24.45% → 16.75% | 20.46% → 22.49% |
| FXF | 11.08% → 8.53% | 14.93% → 16.45% |
| TD | 20.08% → 16.13% | 23.54% → 26.16% |

Errors improved for all providers, but missing terminal reports increased in the later week. Therefore lower error rate alone is not proof of better delivery. Many fetch/script errors occur within a second; longer timeouts would not fix a CSP denial or immediate block. FXF/TD six-second and LI eight-second deadlines remain a separate source of timeout losses. Add bounded diagnostics for policy violations, script/resolve phase, elapsed time, page visibility and expected/actual publisher; add acknowledged transport, stable event IDs, bounded retries and deduplication.

The available retained ClickHouse logs contain **229 unbounded-backfill socket-write timeouts**, with 24.74 aggregate query-hours and 62,036,067,907 rows read across those failed queries. The last query was collected around 22:10 UTC. These are repeated scans, not unique rows or lost leads, and log retention limits historical completeness.

The resolver consumes one long historical HTTP stream while pausing for per-batch lookups/persistence. ClickHouse times out socket writes; the worker can continue draining already buffered candidates before seeing `terminated`. The scheduler runs this full backfill before the next incremental window and retries failed daily backfills without a separate cooldown. The durable fix remains resumable bounded historical chunks, incremental work between chunks, and retry cooldown, with a single writer and acknowledged progress. Backup tuning does not fix that scheduler defect. No resolver restart or checkpoint reset was performed.

## Additional runtime failure fixed

At 22:27 UTC the tunnel health check failed with Go `newosproc`/`errno=11`.
The running tunnel used 102 threads against a 128 process/thread cgroup limit;
the additional readiness process needed more headroom. The cgroup recorded
328,951 limit hits cumulatively (these are not failed visitor requests).
Raised only the tunnel's live limit to 256 and persisted it in Compose, with no
restart. Readiness recovered and consecutive scheduled checks passed. This is
separate from the provider/browser failures.

## Method and evidence

- Start cohorts are distinct install/run/provider groups with 120-second terminal grace, deduplicated telemetry, and existing reviewed bot-UA exclusions. Empty responses are valid no-matches. Unknown bots and requests never reaching capture cannot be ruled out.
- Cookie keys include the installation and browser cookie. Browser/page keys also include `pppid`. The data contained 78 pixel/pppid keys reused across browser cookies, with as many as 439 cookies sharing one key. Joining only on page ID would produce false multi-profile visits.
- Valid captured lower-case MD5/SHA256 observations are linked to latest resolver rows using the actual source-result-ID construction, preserving the raw identifier contract. All eligible result-key/day observations in this extraction had result rows and none had status `error`; `not_found` remains distinct from a missing result. Latest resolution state is not a historical as-of snapshot.
- Providers overlap; do not sum distinct profile counts to estimate unique people. Multiple people may legitimately share a browser. Agreement is corroboration, not verified accuracy.
- Inspectable SQL, daily aggregates, identity-key extracts, summary calculations, site probes and their code are private under `migration/provider-review-20261205/`. Key files: `run_review.py`, `summarize.py`, `summary.json`, `page-key-quality.json`, `current-site-probes.json`, `recent-error-sites.json`, `backfill-errors.sql`, and `fabricdepot-missing-terminals.sql`.
