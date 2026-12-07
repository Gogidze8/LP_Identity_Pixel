December 7, 14:52 UTC — Receipt trial stopped for new page loads.

Through 14:50:11 UTC, 42/53,961 reported positives lacked payloads with receipts
versus 7/53,850 with beacons. The canonical capture now mounts deploy/pixel-beacon.js
(the verified pre-trial template). The 1.3.0 server still serves receipts to open pages.
Candidate and canonical browser probes passed. The scheduled report includes the
trial and any in-flight trial runs after the stop. Treat subsequent new runs as legacy.

# Browser delivery receipts, December 6, 2026

Capture image `identity-pixel/app:1.3.0-delivery`, image ID
`sha256:29f07da41050e5f0a8111e8248c34348578a5e8d52c4efcd452bce5ad29529b7`,
started serving at 17:16:02 UTC. Edge returned to the healthy canonical capture
at 17:17:38. Only capture changed. The previous image is
`identity-pixel/app:1.1.0-botguard2`.

Eligible page runs with a random UUID starting in 8–f use receipts for provider
identity payloads (roughly half). The remaining runs use the existing beacon
transport as a concurrent control. Legacy browsers fall back to beacon. Health
events keep their original transport. The provider requests, deadlines and
correlation fields are shared between the groups. The payload retains the pixel
schema marker 1.0.7 and adds delivery_version=1 and delivery_arm.

A receipt event uses the random run ID plus provider tag. The browser serializes
it once, posts a simple cross-origin keepalive request, and checks the response
body for the same ID. It retries once on a failed or missing receipt (4-second
deadline per attempt). When the page becomes hidden or both attempts fail, it
tries a beacon, with one final keepalive fetch if the browser refuses to queue
the beacon. Pending bodies live only in page memory. An offline browser or
terminated page can still lose an event.

Capture replies after the journal append succeeds. Simultaneous identical bodies
share the same append and subsequent retries get the same receipt. The most
recent 16,384 identities are cached per process. Across restart, cache eviction,
or simultaneous capture instances, retries can append again, but the same body
retains its deterministic request ID for replay and downstream logical
deduplication. The receipt confirms a local append. It does not confirm fsync,
ClickHouse ingestion or profile resolution.

## Verification and rollback

182 tests passed in the capture image. An isolated Chromium cross-origin test
discarded the first reply after the append, retried the same bytes and read the
matching receipt with exactly one journal record. Production checks used real
traffic, raw journal records, ClickHouse payloads and ingest completion flags.

Run [the comparison query](../deploy/identity-delivery-review.sql) with UTC
`start` and `end` ClickHouse parameters. For each transport and provider, compare
the fraction of reported positive runs with an identity payload. Also examine
provider errors per start, missing terminal reports, ingest errors and edge 5xx.
A failure that drops both the positive report and its identity can be invisible.
Eligible runs are randomized at page level, so the three legs from a page are
correlated. Compare over a representative traffic window before widening rollout.

Private deployment evidence is in `migration/delivery-20261206/`. A one-time
user systemd timer `identity-delivery-review-20261207.timer` is scheduled for
Dec 7 at 17:18 UTC to write `review-24h.json` there. It only measures traffic.

If capture becomes unhealthy, use the existing candidate-and-edge cutover
procedure to route to the previous healthy capture, then restore its image and
build args in Compose. Reconcile only capture. For a browser-only issue, serve
the previous pixel template while retaining the receipt endpoint for open pages.
A rollback to the old collector cannot confirm receipts for pages already open.

## Browser design references

Keepalive fetch exposes the response and is appropriate for small receipt-bearing
posts. Queued beacons have a shared 64 KiB limit. Visibility changes provide a
last opportunity to send while the page is hidden. Reliable measurement still
needs server-side counts and deduplication.
[MDN sendBeacon](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/sendBeacon)
and [MDN keepalive](https://developer.mozilla.org/en-US/docs/Web/API/Request/keepalive).

Chrome documents that a page can freeze or disappear without an unload callback.
That is why this release sends during the active visit and flushes on the hidden
transition. [Chrome page lifecycle guidance](https://developer.chrome.com/docs/web-platform/page-lifecycle-api#developer-recommendations-for-each-state).

If the trial shows few transport losses but many provider errors, investigate
provider script-load and fetch failures by site. Extra delivery retries can only
recover identities the provider has already returned. Measure the effect on
usable identities per visit as well as payload delivery before changing provider
timeouts or choosing a single profile for a visit.

## First live check

Through 2026-12-06T17:21:17.738923+00:00 the receipt arm delivered 357 of 357 reported positives, and the beacon control delivered 332 of 332. Provider errors were 146/1309 and 130/1226 starts respectively. The previous 15 minutes had two missing payloads among 3,622 positives. Traffic mix varies, and this short comparison establishes no improvement. The first completed resolver window covered 312 distinct result keys from receipt deliveries, all present with zero processing errors. Existing LI/FXF yield alerts remain visible.
