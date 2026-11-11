# Pixel fetching and bot investigation — November 11, 2026

Read-only production investigation. No browser code, firewall rules, identifiers,
provider settings, checkpoints, or running services were changed. Private aggregate
evidence is under `migration/pixel-review-20261111/`; no credentials or person
payloads are reproduced here.

## Scope and findings

Capture/provider window: **November 10 10:37 through November 11 10:37 UTC**.
Recent provider comparison: November 11 09:37–10:37 UTC. Provider runs receive
120 seconds of outcome grace. Counts group by installation, run and provider;
replayed physical rows do not inflate starts or final outcomes.

### Loading our pixel

The raw collector recorded 159,253 GET `/sync/resolve` requests:
143,211 received active JavaScript and 16,042 received intentionally inert
JavaScript because of the existing country gate. Both are HTTP 200; a country
exclusion is not a failed provider fetch. The loader counts are request counts,
not unique people. Current public probes for both identity hosts returned HTTP
200 JavaScript; the VPS received the expected inert country-gated response.

The owned edge logs cover November 10 18:48 through November 11 10:37 for these
hosts, not the entire 24-hour capture window. They contain:

- 848,358 completed HTTP 200 requests on identity paths.
- One local pre-cutover diagnostic loader request with HTTP 502.
- One real `/id` POST with HTTP 502 at November 11 10:25:40 UTC. Caddy recorded
  a closed upstream connection while writing to capture. This is an isolated
  transport error in the inspected interval, not evidence of an ongoing outage.
- 125 requests without a completed HTTP status: 36 loader GETs and 89 POSTs.
  These do not establish whether the browser disconnected, telemetry was lost,
  or a request was processed before disconnection.

No claim is made about failures before a request reaches Cloudflare/origin.
Blocked scripts, DNS failures, page CSP, extensions and missing callback posts
can be invisible to server logs. Cloudflare security-event analytics access was
unavailable for both zones, so edge-blocked request totals could not be counted.

### Fetching provider identifiers

| Provider | Starts over 24h | Reported errors | Error rate, 24h | Error rate, latest hour |
|---|---:|---:|---:|---:|
| li | 141,655 | 23,331 | 16.47% | 33.52% |
| fxf | 141,268 | 13,114 | 9.28% | 12.90% |
| td | 141,004 | 20,091 | 14.25% | 30.11% |

`empty` is a completed provider response without an identifier, not a fetch
error. Empty outcomes were 54.02% / 71.67% / 53.73% for li / fxf / td.
Another 2.14–2.54% of started provider runs had no received terminal outcome
after the grace period; these cannot all be classified as provider failures.

The largest explicit error buckets over 24 hours:

- li: 16,033 script `onerror` callbacks, 3,813 resolver callback failures,
  3,485 timeouts. The script deadline is eight seconds.
- td: 12,295 `TypeError: Failed to fetch`, 3,082 `Load failed`, 3,971 timeouts.
  Twenty-four HTTP 503 and sixteen HTTP 504 responses were explicitly reported.
- fxf: 6,043 `TypeError: Failed to fetch`, 2,690 `Load failed`, 3,723 timeouts;
  23 unexpected content-type responses. The fetch deadlines are six seconds,
  including response-body parsing.
- Six reports explicitly named a content blocker (three fxf, three td).

Generic fetch/script errors are compatible with browser blocking, CSP/CORS,
DNS/network problems and provider problems. They do not establish any one of
those causes. US Chrome-labelled traffic had more li/td errors than US
Safari-labelled traffic in the latest hour, but that is observational and may
reflect different sites, extensions or traffic composition. User agents can be
spoofed. Do not weaken CORS, change provider behavior, or increase timeouts based
only on these generic error strings.

The existing yield alert compares against a September 17 baseline. A decline
against that old traffic mix does not demonstrate a regression from this cutover.

### Bots reaching the origin

A declared-bot/automation user-agent or HeadlessChrome client-hint screen found
**17,445 of 1,147,480 captured requests (1.52%)**, including **2,152 loader
requests (1.35% of loaders)** and 14,579 `/id` POSTs. This is a signature screen,
not an estimate of all bots. It includes a few known operator Python probes.
Requests from bots disguised as ordinary browsers are not counted by this screen.

| Claimed user agent | Captured requests | Loader requests | `/id` POSTs |
|---|---:|---:|---:|
| AmazonSelectionExplorerBot | 14,578 | 1,824 | 12,754 |
| OAI-SearchBot/1.0 | 1,493 | 187 | 1,306 |
| YelpBot | 464 | 58 | 406 |
| LinkedInBot | 72 | 9 | 63 |

These strings describe what the client claimed; they do not verify vendor
ownership. Most such traffic generated only health telemetry/empty outcomes.
Four OAI-SearchBot-labelled hash posts from fxf carried three distinct MD5 values
across four page IDs. All four derived result keys currently have `success`
results; two include a profile ID. Thus bot-labelled traffic can reach identity
results, not just request logs. No identities or email/hash values are published
in this report. Two additional Python hash probes are separately classified as
operator/test traffic and excluded from that four-result finding.

A separate high-repeat client made 990 loads for one installation/referrer with
a normal-looking WebKit user agent. That warrants review, but volume alone does
not prove automation or justify blocking a shared IP.

Live Cloudflare custom rules were inspected for both domains. Existing blocklist,
verified-bot, headless and reviewed-crawler protections remain enabled. The
newly observed AmazonSelectionExplorerBot, OAI-SearchBot, YelpBot and LinkedInBot
strings are not explicitly covered by the reviewed crawler expressions. A
`cf.client.bot` rule only applies when Cloudflare classifies the request that way;
origin observations show these requests were not stopped. Robots/favicon/root
requests are outside the identity-path-scoped protections and must not be
confused with execution of the identity pixel.

## Next actions supported by this evidence

1. Review narrow additions for the observed crawler signatures on the two
   identity hosts and `/sync/resolve`, `/id`, `/id/` only. Avoid blanket IP or
   generic browser-version blocks. Keep human-initiated fetch clients distinct
   from autonomous crawlers.
2. Flag bot-labelled observations before publishing new identity matches; review
   the four existing results before any corrective publication. Preserve original
   evidence and result versions. Do not delete records or rewrite checkpoints.
3. Reproduce failures on an affected site/browser with its network and CSP
   diagnostics. The existing coarse script/fetch messages cannot identify the
   underlying blocking mechanism. Any instrumentation change must preserve the
   existing provider calls, deadlines and browser association contract.

Evidence: `http.json`, `providers.json`, `provider-cohorts.json`, `edge.json`,
`edge-errors.json`, `public-probes.json`, `bot_totals.json`, `bot_uas.json`,
`bot_payloads.json`, `bot_hash_events.json`, `bot_results.json`, and
`concentrated-clients.json` in the private investigation directory.
