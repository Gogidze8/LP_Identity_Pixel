# Identity bot protection

Deployed November 11, 2026; extended December 9, 2026. Current policy:
`automation-20261210-v5`: 201 User-Agent tokens plus 6 exact User-Agents, plus
behaviour-proven networks, two request-shape rules and a reload-loop limit in
`src/bot-networks.mjs`. See the dated extensions below for what changed and what is
NOT yet done at Cloudflare.
This is a conservative exclusion policy, not a measured 99.9% bot classifier.
User-Agent signatures are self-declared and spoofable; disguised automation can
pass. No country, shared IP, traffic-volume, or generic `bot` substring alone is used
to decide that a visitor is a bot. Since v4 an IP or range is listed only with
behaviour evidence (see below), and volume counts only as a sustained single-site loop.

## December 25, 2026: AI agents admitted (policy v8)

This supersedes the statements below that AI agents are refused at capture.

Owner request: let AI agents reach the Pixel. Policy v7 went live at 14:12 and v8 at 14:26. Capture `1.3.8-aiagents` and guard `1.1.8-aiagents` admit the 23 declared agents in `AI_AGENT_SIGNATURES` (`src/bot-policy.mjs`). Worker `1.2.21-aiagents` went live first, at 14:25, and excludes all 23 from person identification. Earlier `amazon-QBusiness` traffic had produced 26 person results in 30 days. Those results were not changed. Always update the worker before admitting a new agent. User agents are self-declared and unverified. Listed networks and the reload limit still apply. AITrainingBot, HeadlessChrome, crawlers and scripts stay blocked.

The worker previously carried the v3 token list. It now has the full v8 list, so historical backfill also skips the v5 and v6 agents.

NOT done: Cloudflare. No credential was available and no rule was changed. It still returns 403 on both hosts for GPTBot, ChatGPT-User, OAI-SearchBot, OAI-AdsBot, ClaudeBot and PerplexityBot. The other 17 return 200 publicly. The fortnum rule also blocks `cf.client.bot`, so genuine verified agents may be refused there even where a probe passes. ClaudeBot and PerplexityBot are refused on cdn by something absent from `deploy/bot-policy-cloudflare.json`, so that inventory is incomplete. To finish, put `CLOUDFLARE_API_TOKEN` (Zone WAF Edit on both zones) in `secrets/cloudflare.env`, mode 600. Run `python3 -B scripts/cloudflare_ai_agents.py`, review the plan, then add `--apply`. It saves each original rule under `migration/`. Probe both hosts again and refresh the inventory. The script has only been tested offline against the recorded rules.

Tests: 266 Node and 40 Python. Image diffs show only the intended files changed. The worker was stopped during a resumable backfill slice with empty outboxes. Of seven checkpoint and settings files, only `backfill-schedule.json` changed. Its first cycle after the restart ran. Capture used the journaled candidate swap. The candidate exited 0 with an empty journal and all rotated files were replayed to EOF. The edge log showed only 200 and 403 in the first minute. The hourly guard passed 466 blocked probes, two browser controls and two agent controls. It sends one admitted `Claude-User/1.0 IdentityGuardProbe/1.0` request per host. Leave IdentityGuardProbe out of agent counts. By 14:30 no real agent visit had been captured, so admission is proven by probes only.

Rollback: capture `1.3.6-botpolicy6` and guard `1.1.6-botpolicy6` with the same candidate swap, using `migration/ai-agents-20261225/compose-before.yaml` and its `before/` sources. Keep worker `1.2.21-aiagents` until no admitted agent traffic remains to process.

## Enforcement

Only `cdn.rktad.com` and `fortnum.leadpipe.com`, on `/sync/resolve`, `/id`, and
`/id/`, are affected. IP/company/form/partner hosts remain outside this collector.

The full token list is `BOT_SIGNATURES` in `src/bot-policy.mjs`. The first nine
(v1) reviewed tokens: AmazonSelectionExplorerBot, OAI-SearchBot, OAI-AdsBot, GPTBot,
ChatGPT-User, YelpBot, LinkedInBot, FackleBot, and HeadlessChrome. ChatGPT-User
can represent a user-initiated automated fetch; it is deliberately excluded from
person identification. These tokens do not authenticate the operator's identity.

1. Cloudflare blocks the nine v1 crawler tokens before origin (the 89 tokens added
   on December 9 are enforced at origin only until Cloudflare is updated). Existing verified
   bot, reviewed crawler, and headless rules remain in place. The two reviewed
   crawler rules were extended, preserving their original expressions. Their
   deployed configuration is in `deploy/bot-policy-cloudflare.json`; this file is
   an inventory, not an automatically applied Cloudflare controller.
2. Capture checks complete, case-insensitive tokens in User-Agent, plus the
   HeadlessChrome client hint, before reading identity bodies. Rejections return
   403 and save only request ID, time, host/path, method, signature and policy.
   They save no query string, IP, cookies, body, or identifiers. Replay excludes
   these records from raw/payload/event tables; its request-ID completion marker
   may still be written. Cloudflare-blocked traffic never reaches this audit.
3. Resolver candidate and metadata queries exclude the reviewed User-Agent
   signatures, including during historical backfill. The unresolved monitor uses
   the same exclusion. Provider/browser contracts and result IDs stay unchanged.

Cloudflare uses its existing `contains` expressions; the collector and resolver
use token boundaries. The implementation is `src/bot-policy.mjs`.

## Hourly service

Compose service `bot-guard` runs immediately at startup and every hour thereafter.
Blocking itself is continuous. It checks two blocked origin probes per signature
(196 with policy v2; 18 with v1) and two normal browser controls, then reads the previous hour's source requests for up to 50
unreviewed crawler-like signatures. These are review candidates only: the job
never promotes a new signature or blocks an IP automatically. It verifies origin
enforcement; it does not continuously verify or repair Cloudflare rules.

State is in `state/bot-guard/latest.json`, hourly JSON files, and `health.json`.
Candidates include User-Agent and request counts, not IPs or identity hashes.
Health fails after a failed check or a success older than 75 minutes. Failed
checks retry after five minutes. Docker health is local status, not a notification
integration. The first successful check was 2026-11-11T10:52:54Z.

The service uses a source-read credential from `secrets/bot-guard.env`, generated
by `scripts/configure.py` from existing private credentials. Restore that file
through configuration before starting the service. It has no Cloudflare write
credential, no B2 credential, and no resolver ownership. The worker retains its
existing five-minute and daily backfill schedules and preserved checkpoints.

```sh
docker compose ps
docker compose logs --tail 10 bot-guard
cat state/bot-guard/latest.json
docker compose exec bot-guard node scripts/bot-guard.mjs health
```

## December 9, 2026 extension (policy v2)

Four weeks of hourly candidates (671 reports, 99 distinct User-Agents) were reviewed
at the owner's request to block every agent that is certainly automation. 97 of
the 99 declare themselves a crawler, scanner, link-preview or AI fetcher and are
now covered by 89 added tokens (about 103,900 candidate requests, most of them
POSTs; AITrainingBot alone 78,888). Two were left out as not certain: `Brightbot 1.0`
and `CenterBot/1.0` on an iPhone Safari agent. `facebookexternalhit` is included: it
is the link-preview fetcher (also sent by iMessage previews), never a page visit.

Tokens may now contain a dot, slash or space (`ID.me-PDOA-Bot`, `investshield.it/bot`,
`Wiretap Labs Domain Validator`). The module rejects any other character at load,
and a dot is emitted as `[.]` so the SQL literal carries no backslash.

Live since 12:05-12:07 UTC: capture `1.3.1-botpolicy2`, worker `1.2.7-botpolicy2`,
bot-guard `1.1.1-botpolicy2`. Each is its previous image plus only
`src/bot-policy.mjs` (verified per file). Details, verification and rollback are in
the December 9 12:07 UTC entry of DEPLOYMENT.txt.

NOT done: Cloudflare. No Cloudflare credential was available to this change, so
these 89 tokens still reach origin, where capture answers 403 without reading the
body. Proposed rules are in `deploy/bot-policy-cloudflare-pending-20261209.json`
(prepared, unapplied; new rules, the two existing reviewed rules untouched).
`deploy/bot-policy-cloudflare.json` still describes what is deployed there.
No IP was blocked and no heuristic was added. Past results for these agents are kept.

## December 9, 2026 extension (policy v3)

Automation that does not call itself a bot: scripts and HTTP libraries, page-speed
testers (Lighthouse, WebPageTest), Google tools, AI agents and fetchers, link previews,
and self-declared scanners and research tools. A missing or blank User-Agent and the
exact values noua, node, Ruby, Google and unknown are also refused. 61,621 requests from
145 agents in the prior four weeks. Real in-app and privacy browsers stay allowed. The
hourly review filter was widened so this class appears for review. Details: the
December 9 12:38 UTC entry of DEPLOYMENT.txt. Cloudflare was not changed for v3.

## December 9, 2026 extension (policy v4): networks and reload loops

Capture checks CF-Connecting-IP against `BLOCKED_NETWORKS` (scanner farms, Meta's
crawler range, iQor's 24/7 monitors, a burst source, and 78 IPs whose desktop
"Chrome" never sends client hints while visiting 10+ customer sites). It also refuses
an IP that loads the same site more than 1,000 times in a rolling hour, for 24 hours.
Audit records carry the label (`Network:<label>` or `ReloadLimit`), never the IP.
Listed IPs are a snapshot: cloud addresses rotate, so re-run the per-IP review
(queries in the December 9 14:19 UTC DEPLOYMENT.txt entry's evidence) rather than
growing the list by hand. Never list an IP for country, ISP or volume alone.

## December 10, 2026 extension (policy v5): request shapes, one network, two tokens

Owner request: block clear scrapers that produce no identities, and bots. Each rule was
checked against all retained capture data (Nov 10 - Dec 10) for identity yield, then
the JS rule itself was replayed over 24 hours of live requests (0 identities blocked).

- Request-shape rules, GET /sync/resolve only (`HEADER_RULES`, audit `Headers:<label>`).
  They judge the request, not the address: a real browser on the same IP passes.
  - `script-scraper`: Chrome-family UA (Chrome >= 80, not iOS), page-navigation
    `Accept: text/html...` and no `Sec-Fetch-Site`. Real Chrome sends `Sec-Fetch-*`
    on every HTTPS request. 30 days: 451k loads, 197k rotating IPs, 134+ sites; of
    284,936 IP+UA pairs that only ever sent this shape, 0.07% posted and 2 identified.
  - `renderer-139`: exactly `Chrome/139.0.7258.139` with no client hints, no
    Sec-Fetch and no Referer (GCP and others). 30 days: 3,133 loads, 685 IPs, 0 identities.
- Network `cn-scanner-farm-2`: 202.46.61.0/24 and 202.46.62.0/24 (one Chrome 133 build,
  no hints, round the clock). 30 days: 11,312 loads, 0 posts, 0 identities.
- Tokens `CodeStringers-research` (335 requests in one burst, 0 identities) and
  `SendsitiveBot` (self-declared; 1 identity in 28 days) from bot-guard review.

Deliberately NOT blocked: the same Chrome 133.0.6943.141 build without hints on
residential IPs (24 distinct real identities on fashionfabricsclub.com), and the
general "desktop Chrome without hints and Sec-Fetch" shape (51 identified pairs).
A missing header alone is never a rule. The worker keeps the v3/v4 token list
(capture refuses the two new agents, so no new observations of them arrive).

## Evidence and remaining limits

The exact deployed app image passes 129 Node tests, including both hosts, normal
browser/device names, rejected POST bodies, replay exclusion and unknown-signature
non-promotion. Live source candidate and aggregated metadata queries were checked
against the dedicated ClickHouse. The initial metadata predicate exposed a
ClickHouse aggregate-alias collision; botguard2 fixes it using a qualified source
column. No checkpoint was advanced to conceal the failed attempt.

Private rollout evidence: `migration/bot-guard-rollout/`. Earlier fetch/bot
investigation: `docs/PIXEL_FETCH_REVIEW_2026-11-11.md`. Four historical result IDs
were linked to OAI-SearchBot-labelled observations in that investigation, including
two profile matches. They are preserved for review, not silently deleted or
retracted from downstream consumers. New filtering is not retroactive deletion.

Provider failures and existing backfill/checkpoint lag remain separate operational
issues. Full B2 backup/restore-chain completion and final standalone sign-off are
still pending; bot protection does not create a readiness marker.

## Changes and rollback

Review a new signature against real requests and benign lookalikes, update the
policy and tests, build a new app image, and check actual ClickHouse queries.
Update the scoped Cloudflare expressions separately when needed. Do not auto-block
a candidate merely because its User-Agent contains `bot` or its volume is high.

Roll back using the preserved previous image and the scoped capture/worker rollout
procedure in the handoff. Stop the sole worker before replacing it; preserve all
logs/checkpoints/outbox and avoid an unrestricted Compose recreation. Stopping
`bot-guard` only stops verification, not enforcement. To undo the Cloudflare change,
restore only the two reviewed-rule expressions from the private
`migration/bot-guard-rollout/cloudflare-before.json` snapshot after checking for
later edits. Never replace an entire zone ruleset from an old snapshot.
