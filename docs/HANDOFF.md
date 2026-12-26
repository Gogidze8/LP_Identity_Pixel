### December 26, 13:18 UTC — Agent Pixel removed

At the owner's request, the `agent-pixel` container, its Compose network, all `identity-pixel/agent-pixel` images (0.1.0 to 0.1.6) and the `agent-pixel/` folder, including its log, were deleted. The folder was never in Git, so it cannot be restored. The December 25, 14:25 entry about it is historical. Existing identity services were not restarted. NOT done: the `agentid.rktad.com` route on tunnel `leadpipe-identity-pixel` and its DNS record still exist, so that host returns 502.

### December 25, 14:25 UTC — Separate agents-only Agent Pixel running for agentid.rktad.com

New folder `agent-pixel/` is an independent agents-only identity pixel for `agentid.rktad.com`; existing pixel source, Compose project, hosts, Caddy identity blocks, logs and provider contracts are untouched. Compose project `agent-pixel` runs `identity-pixel/agent-pixel:0.1.0` on `127.0.0.1:8891` (8890 was already used by `enrich.datasdk.ai`), healthy, writing `agent-pixel/logs/agent-identity.jsonl` (currently empty). Host Caddy `/projects/caddy/Caddyfile` has a new `agentid.rktad.com` block proxying to `127.0.0.1:8891`; pre-change copy `/projects/caddy/Caddyfile.before-agent-pixel-20261225`. Existing identity hosts still return 200. Caddy ACME for `agentid.rktad.com` currently fails NXDOMAIN until DNS exists. The container is also attached to `identity-pixel_identity_private` as `agent-pixel`. The existing tunnel `leadpipe-identity-pixel` now routes `agentid.rktad.com -> http://agent-pixel:8891` with automatic proxied DNS and Cloudflare TLS; the public host is live and the temporary host Caddy block was removed after reload. Verified public `/healthz` 200, `/pixel.js` 200, `/` 200, schema 200, agent `/pixel` 402 challenge, and one full retry 200 `agp_24aa3ef209c33363fcd782f2cc079497` written as site `live-check` (email `live-check@example.com`). Existing `cdn.rktad.com` still 200. Later image `0.1.1` replaces the root page with a minimal LeadPipe landing page that no longer advertises the protocol, schema links or embed snippet; `/healthz`, `/pixel.js` and `/` verified 200 publicly after the update. Tests 8/8. Image `0.1.3` adds public `/test` page (loads the pixel with site `test`; root remains only "Agent ID") for browser-agent testing; `/test` verified 200. Image `0.1.5` logs every agent visit, discovery fetch, challenge, decline and successful submission (`agent_visit`, `agent_discovery`, `agent_challenge`, `agent_decline`, `agent_identity`); `pixel.js` now opaque-locks the page with no close control and unlocks/opens it only after submit, and sends a decline beacon on leave. Challenge binding is User-Agent + site (not IP, because IPv4/IPv6 egress changed between requests). Tests 9/9; live visit/discovery/challenge/decline events verified. Existing root remains only "Agent ID" and existing pixel is untouched. Image `0.1.6` changes the gate/402 wording to a private invitation prompt: "Who sent you? Confirm the person and company that sent you" (labels: person who sent you, company they represent, company domain, their work email; button "Confirm and open page"). Tests 9/9; live 402/prompt and `/test` verified.

Agents receive `402` with a signed single-use challenge, schema and required headers; non-agents receive `403 agents_only`. Required identity headers are `X-Agent-Company`, `X-Agent-Company-Domain`, `X-Agent-Person`, `X-Agent-Email` (email domain must match company domain), optional role/name/vendor. Challenge TTL is 600s and is bound to User-Agent, client IP and site. Success appends a `declared_unverified` record before `200`. `pixel.js` injects a blocking gate only for agents (`402`); humans get `403` and no gate. `AGENT_PIXEL_SECRET` is unset, so the HMAC key is ephemeral per boot.

Tests: `cd agent-pixel && npm test` passes 8/8; Compose config validates. NOT done: DNS for `agentid.rktad.com` (owner adding), verified public TLS, persistent secret, and production traffic. Rollback: `cd agent-pixel && docker compose down`; restore `/projects/caddy/Caddyfile.before-agent-pixel-20261225` and reload Caddy if removing the route.

### December 25, 14:26 UTC — Declared AI agents admitted at Pixel capture (policy v8)

Owner request: let AI agents reach the Pixel. Policy v7 went live at 14:12 and v8 at 14:26. Capture `1.3.8-aiagents` and guard `1.1.8-aiagents` admit the 23 declared agents in `AI_AGENT_SIGNATURES` (`src/bot-policy.mjs`). Worker `1.2.21-aiagents` went live first, at 14:25, and excludes all 23 from person identification. Earlier `amazon-QBusiness` traffic had produced 26 person results in 30 days. Those results were not changed. Always update the worker before admitting a new agent. User agents are self-declared and unverified. Listed networks and the reload limit still apply. AITrainingBot, HeadlessChrome, crawlers and scripts stay blocked.

The worker previously carried the v3 token list. It now has the full v8 list, so historical backfill also skips the v5 and v6 agents.

NOT done: Cloudflare. No credential was available and no rule was changed. It still returns 403 on both hosts for GPTBot, ChatGPT-User, OAI-SearchBot, OAI-AdsBot, ClaudeBot and PerplexityBot. The other 17 return 200 publicly. The fortnum rule also blocks `cf.client.bot`, so genuine verified agents may be refused there even where a probe passes. ClaudeBot and PerplexityBot are refused on cdn by something absent from `deploy/bot-policy-cloudflare.json`, so that inventory is incomplete. To finish, put `CLOUDFLARE_API_TOKEN` (Zone WAF Edit on both zones) in `secrets/cloudflare.env`, mode 600. Run `python3 -B scripts/cloudflare_ai_agents.py`, review the plan, then add `--apply`. It saves each original rule under `migration/`. Probe both hosts again and refresh the inventory. The script has only been tested offline against the recorded rules.

Tests: 266 Node and 40 Python. Image diffs show only the intended files changed. The worker was stopped during a resumable backfill slice with empty outboxes. Of seven checkpoint and settings files, only `backfill-schedule.json` changed. Its first cycle after the restart ran. Capture used the journaled candidate swap. The candidate exited 0 with an empty journal and all rotated files were replayed to EOF. The edge log showed only 200 and 403 in the first minute. The hourly guard passed 466 blocked probes, two browser controls and two agent controls. It sends one admitted `Claude-User/1.0 IdentityGuardProbe/1.0` request per host. Leave IdentityGuardProbe out of agent counts. By 14:30 no real agent visit had been captured, so admission is proven by probes only.

Rollback: capture `1.3.6-botpolicy6` and guard `1.1.6-botpolicy6` with the same candidate swap, using `migration/ai-agents-20261225/compose-before.yaml` and its `before/` sources. Keep worker `1.2.21-aiagents` until no admitted agent traffic remains to process.

### December 24, 19:15 UTC — Deep internal penetration test completed

Eight coordinated read-only sub-agent swarms assessed external web/DNS/TLS, api.aws53.cloud and MCP, the identity pixel/ClickHouse graph, IP2Company partner/capture, host infrastructure, source/dependencies, backups, logging and live business logic. All deliverables and evidence are in `leadpipe.com_pentest/` (`README.md` is the index; formal report at `deliverables/04_Leadpipe_Deep_Penetration_Test_Report_2026-12-24.pdf`). Consolidated result: 73 findings (2 High, 32 Medium, 35 Low, 4 Info) and 160/160 checklist controls assessed (78 Pass, 82 Fail). High findings: passwordless host shared ClickHouse `default` exposure via Tailscale/Docker bridge; unauthenticated arbitrary `/id` events ingested and published to the identity feed.

No restarts and no firewall, DNS, sysctl, container or deployment changes. Side effects were throwaway only: six example.com trial organizations/users (S2 x3, S8 x3; prior 2026-12-23 org kept), 2 Company Credits, 1 2FA backup code, 1 MCP client, pending whitelabel onboarding, one unused prepared Dodo checkout session expiring 2026-12-25T17:49:14Z, test pixels/webhooks deleted, and one synthetic `not_found` identity result at pixel `00000000-0000-4000-8000-000000000001` / `pppid s4-probe-001`. See report Appendix B and `leadpipe.com_pentest/README.md`.

### December 24, 14:57 UTC — Capture recovered after host reboot

The host stopped at about 14:43:20 UTC and booted at 14:52. The cause is not established. The IP2Company services returned by themselves and collected from 14:53. Identity capture did not. It crash-looped with `Capture mirror prefix mismatch` and the public pixel returned 502 until 14:57:40 UTC.

The active mirror `logs/requests-20261224T134536754Z-7-998202633093.jsonl` ended in 1,550 zero bytes starting at offset 265,800,178, on a record boundary. The rest matched the journal byte for byte. The journal held 62,839 valid records in 265,803,687 bytes. Replay was at 250,515,901 with nothing pending, before the damage. With owner approval, capture was stopped, only the zero bytes were trimmed, and the same container was started. It refilled the mirror from the journal and the files compared equal. The inode, journal content and checkpoint were not edited. Copies of the original files are in `backups/capture-mirror-repair-20261224`.

Replay then finished that file and moved to the new one. The 14:58 worker cycle exited 0 for ingest, enrichment, forms, returns and primary. All 18 containers were healthy at 14:58:55. Edge logged 747 responses with status 502 on fortnum.leadpipe.com from 14:53 to 14:57. Those requests and any made while the host was down were not captured.

Capture can stop the same way after another unclean shutdown. No code change was made. The `/projects` allocation setting returned to 640 at boot and was not reapplied.

### December 23, 14:37 UTC — Optional form matching

Worker `1.2.20-form-settings` is live. All pixels were enabled at launch. Manage a source Pixel UUID with `scripts/form-identity-setting "$PIXEL_ID" off`, `on` or `status` on this host. See [form settings](FORM_IDENTITY.md#per-pixel-form-setting). No dashboard or API change was made. Keep the timestamped policy in `state/form-identity-settings.json` through recovery. Never initialize over lost settings. Disabled visits use provider-only decisions and cannot seed or inherit a remembered form. Re-enabling requires a fresh form to establish memory.

The worker was replaced between successful slices. Its original restart policy, schedules and checkpoint files are intact. The preceding image `1.2.19-fast-primary` ignores all opt-outs. Only roll back to it before the first opt-out. After an opt-out, keep a policy-aware worker or pause publication until one can run. Preserve all outboxes and cursors. The shared capture, IP form export and API feed contract are unchanged.

### December 25, 10:38 UTC — Quick Enrich stalled, finished data loaded into QQ

The provider has rejected the API key with HTTP 401 since December 24, 22:49 UTC. 5,448 of 6,471 contact batches are finished. `qe-contacts-20261224` was left running and retries. It continues by itself if the same key is reactivated. Batches 5394 to 5398 were submitted before the rejection and their task IDs were dropped, so they can be charged again. `contact_resume.py` does not accept the `retry` state yet and needs that change before a restart with a new key.

Finished data is in database `QQ` on the host ClickHouse, not the Identity Compose server: 21,570,361 companies, 152,845,201 people and 54,480,000 contacts. Parquet, reports and scripts are in `QQ/`, which is excluded from Git locally. `QQ/raw` holds hard links to the export, so never edit those files in place. Every field matched the raw files in both the database and Parquet. See `QQ/README.md`.

A zip of the Parquet files is in the private B2 bucket `qq-data-20261225-5c87cfc6`. Its signed link expires January 1, 2027. The management key created the bucket and was not added to any job. No Compose service or shared filesystem setting was changed.

### December 24, 14:57 UTC — Quick Enrich contacts resumed after reboot

The host went down at about 14:43 UTC and booted at 14:52. The cause is not established. Company and people downloads and packing had already finished. The contact worker resumed as the transient user service `qe-contacts-20261224`, which replaces `qe-contacts-20261223`. It runs `contact_resume.py start` in the tuning directory. All 4,569 finished batches were kept. Six submitted bulk tasks were downloaded under their original task IDs. 647 saved individual rows from batch 3760 are reused.

It does not start by itself after a reboot. Before another resume, confirm that saved task IDs of `pending` and `completed` entries still answer, since the original worker submits a new paid task when an ID cannot be read. Then run `python3 -B contact_resume.py check` and start it as a new user service. The old `contact_run.py` guard only accepts the December 23 state. No ClickHouse import was started.

### December 23, 14:23 UTC — Quick Enrich host export

The private December 21 export runs independently of Identity Compose. Run `python3 -B exports/quickenrich-20261221-tuning-20261223/progress.py` from the project root for local progress. The original scripts, settings and packer remain in place. The contact worker `qe-contacts-20261223` resumed at 11:17 UTC with all 2,898 prior queue entries matched and 23,340,000 rows saved.

The original people process finished partition 2 at 13:20 UTC. Staging paused at that checkpoint until the user service `qe-people-20261223` took over at 14:23 UTC. It resumed all 29,303,702 staged rows. The first 27 publications and the original last partition reconciled with the packer, including its 1,091 prior buffered rows. All 10,823 baseline files passed byte checks. Export and enrichment are still in progress. No ClickHouse import was started.

Both services are transient and survive logout. After a reboot, check the services, packer and private tuning README before restarting. The people service retries failures using its durable cursors. The contact service requires reconciliation of outstanding tasks before a restart. Keep both export directories private and avoid duplicate writers or resubmissions.

### December 23, 11:18 UTC — Bot policy v6

Both Pixel hosts now use capture `1.3.6-botpolicy6` and guard `1.1.6-botpolicy6`. The hourly check expects 508 blocks and two controls. The dynamic Lounge Wagon rule is tested offline to avoid manufacturing a burst in production. It requires the exact Linux Chrome 154 or 159 request headers on that site and four different source addresses loading the script in a rolling two minutes. It allows the initial loads and expires as addresses age out. The state belongs to one collector and clears on restart. The Windows 123 and Chromium 148 combinations also reject direct POSTs. iQor matching is site-specific.

Check aggregate `bot_signature` counts in the capture journal. Internal guard probes are included there. Use the public edge log for external 403 counts. These blocks never enter raw replay or the identity feeds. The separate IP2Company scheduler filters the 35 named agents from the form export. Original journals and prior results are unchanged. Existing consumer links have not been withdrawn. Keep watching for legitimate losses and previously reported provider alerts.

For rollback, pin capture `1.3.5-capture-journal` and guard `1.1.5-guard-heartbeat` with builds disabled. Use the separate-journal candidate and Caddy admin switch procedure described below. Keep the primary journal and log mounts. Drain and verify the candidate journal before removing the temporary container. Recreate only capture and guard. Never move a checkpoint back.

### December 22, 15:40 UTC — Shared filesystem allocation

Keep the verified runtime setting of 512 blocks in `/sys/fs/ext4/md2/mb_group_prealloc` for the current mount. Before any future change, check `findmnt -no SOURCE,FSTYPE,OPTIONS /projects` for /dev/md2 and ext4, then check the current sysfs value and `errors_count`. This is a shared filesystem. No automatic reapplication at boot was installed. A reboot or fresh mount can restore the old 640-block default. The kernel trace showed repeated long stripe-aligned searches at 640 and fast allocations at 512. The 640-block on-disk stripe width, barriers, journal settings and checkpoint protocol are unchanged.

If a regression warrants rollback on the same mount and the value is still 512, an authorized operator can restore the original value with `printf '640\n' | sudo tee /sys/fs/ext4/md2/mb_group_prealloc`. Verify the value, kernel errors, free space, bridge latency, normal backfill progress and publication clocks. Avoid remounting or resetting cursors. Monitor long-term fragmentation and large-write throughput separately. The short trial covers the live workload only.

The rollback timer was disarmed at 15:54 UTC after the checks passed.
The backfill slice that timed out at 15:33:57 UTC recovered on automatic retry at 15:55:11. The scheduler cleared the retry delay. Historical work continues. Large reference table reads still approach the time limit. Do not reset progress. Four provider yield warnings and a provider error-rate alert were still visible at 15:53 UTC.

### December 22, 12:12 UTC — Early primary decisions and provider votes

Worker `1.2.19-fast-primary` supersedes the earlier policy below. The switch took place between slices with unchanged checkpoints. No consumer schema changes. The first cycle reissued 195 of 196 old conflicts as successes and kept one unbound page unresolved. It used the existing primary feed start. The earlier raw history stays intact. See [the bridge guide](PRIMARY_BRIDGE.md) for ranking evidence, limitations and reader behavior.

Direct forms and same-browser form memory take precedence. Two independent legs agreeing on the same address win a provider split. Otherwise use LI, then TD, then FXF. Estimates stay local to the page. A different page without a form can select a different person on the same browser. Preserve API deduplication and verified direct identities. Apply later revisions to the same page, including corrections between two successes and withdrawals. The remote application switch is unverified.

The new form and return timing also applies to the separate form and return feeds. Preserve `state/form-provider-cursor.json`, pending form files, outboxes and primary progress. The original settled coverage is still the recovery boundary. In `state/primary-health.json` an early decision stays in `awaiting_review` until the mature pass. Check `ready` separately for eligible but unfinished work. Storage remains variable. Initial form processing spent 45.11 seconds publishing two batches. Inspect existing yield and identification alerts separately.

By 12:19 UTC the initial queue had drained. 32 pages still awaited input coverage and 1,474 were in the normal review window. The feed selected 501 of 503 competing pages with zero discrepancies in the 456 votes and fallbacks. Seven of 1,463 scopes without forms saw different addresses across pages. Loader to emission median was 268 seconds for the first 73 fresh successes. The earlier median was 3,980 seconds. All 18 containers were healthy. Five provider yield flags and the identification report warning remained.

Validation passed 256 Node tests, 38 Python tests and two isolated ClickHouse runs covering voting, lost acknowledgments, withdrawal before settlement, stable IDs, migration, both reader paths and local backup checks. No full remote restore was attempted.

### December 22, 11:10 UTC — Prepared primary feed

Backup `1.2.8-primary` and worker `1.2.18-primary` are live. The five read-only adapter tables are available. The [primary bridge guide](PRIMARY_BRIDGE.md) covers the API table substitutions, independent cursor, verified direct identity priority, session reconciliation, rollbacks and tests. The API application remains on its existing path. The earlier form and return instructions apply to readers that continue to consume the separate feeds. Avoid applying those instructions a second time to primary decisions.

The comparison starts at loader time 2026-12-22T09:50:00Z, after the last historical mismatch at 09:47:33 UTC. An unambiguous form and established form memory take precedence. Provider-only aliases require complete validated shared profile evidence. A contradictory provider-only switch on a verified browser is held. A form can establish a different person. The publisher preserves every raw candidate and supplies a stable primary result ID per page. Repeated visits remain separate events. LI, TD and FXF consensus and repeated appearances are measured privately. Neither changes the winner. Run `scripts/primary-accuracy.sql` on dedicated ClickHouse for site-level comparisons with later submitted addresses.

The original worker stayed busy across successive backfill slices. The last slice completed at 11:10:16 UTC. The next incremental enrichment attempt was interrupted before publication. The scheduler exited cleanly, all six checkpoints were byte-identical across the stop, and all outboxes were empty. The replacement resumed the same window. No capture, replay configuration, database service or host cron changed. The backup guard verifies that the primary clock agrees with the current results and changes, and that no primary batch is in progress. Preserve all primary tables and state. Full remote restore remains unverified.

The first completed run published 192 page decisions with 131 selections. Of 44 competing pages, one had a valid return and 43 stayed on hold. Three provider agreements stayed in the measurement data. All 32 direct and return selections agreed with their source emails. No verified browser scope had two primary emails in this first sample. All 18 containers were healthy. The current result, feed, backup guard and host cap agreed. The identification report and TD yield warnings predated the new worker. The initial monitoring pass ran before the new scheduled jobs completed. At 11:12 UTC a fresh read-only health check passed with no flags. The separate identification report at startup showed 20.54% against a 29.81% baseline. Read `state/primary-health.json` for current coverage, deferred pages and publication counts.

### December 22, 10:39 UTC — Form priority on provider disagreement

The single scheduled Identity worker uses `1.2.17-form-priority`. The authoritative form rule applies to newly evaluated pages, including normal rechecks. Historical mismatches were counted offline. There was no bulk lead rewrite, cursor change, additional resolver or API deployment. Keep the existing provider, form and return histories. A historical `mismatch` stays under its prior rule unless re-evaluated.

**Reader change required.** In the original form feed, an `identify` with the boolean `payload.form_override = true` wins over differing successful providers. The older fallback without the flag still requires no successes. Show one ordinary lead using the exact form address. Use the supplied profile only when independently verified against the page. A different provider's details must never fill missing fields. See [the API handoff](FORM_IDENTITY_API.md) for stale revisions, direct verification, credits, suppression and return-feed ordering. The direct override also establishes memory for later verified pages on that browser and site.

The aggregate form monitor reports `overrides`, `overrides_typed` and `overrides_competing`. The resolver log reports `published_override` and `published_override_profile`. Zero activity can omit a counter. Check both commit clocks, both form outboxes and `state/form-return-health.json` before assessing coverage. A direct decision can withdraw an earlier return assignment. Keep the direct decision when processing that withdrawal.

The old worker stopped cleanly between jobs. Checkpoints were preserved and all 18 containers were healthy by 10:41 UTC. Both form jobs passed and both committed versions matched the respective results and feeds. The first three live overrides each replaced one different provider email with the exact submitted email. All three stayed email-only and seeded browser memory. The separate identification report flagged 18.65% against a 29.81% baseline for the hour ending 10:37 UTC, before this deployment.

**Remaining multi-identity cases.** The 24-hour estimate in DEPLOYMENT.txt leaves 15,523 pages across 6,329 site-scoped browser IDs. Of those browsers, 1,840 repeated the same candidate set on 8,413 pages. Only 72 pages had one common nonempty profile ID covering all email candidates. Check independent evidence before combining aliases. Preserve the underlying page and provider histories.

Between December 14 at 17:10:26 and December 22 at 09:44:56 UTC, where LI and TD agreed against FXF and each provider had one email, the first submitted form per pixel and email in that scenario matched LI and TD in 90 of 151 cases, FXF in three, and neither in 58. A separate check used the latest competing page without a recorded form in the 24 hours before the first observed browser rule in the window, when that rule was a submission. Deduplicating by pixel and submitted email across scenarios gave 41 such LI and TD agreements across 15 pixels. The later submission matched the pair in 27, FXF in two and neither in 12. These samples can overlap. Exact email agreement does not prove a person's identity. Test predictions against subsequent submissions without changing live leads.

### December 22, 09:57 UTC — Capture and edge log isolation live

Both pixel hosts use capture `1.3.5-capture-journal`. Edge is back on `capture:8876` with its original Caddyfile. Both temporary services exited cleanly and were removed. All 18 monitored containers were healthy. The single worker, backup, tunnel, databases, IP services and browser code stayed unchanged. Scheduled replay processed the entire candidate file without pending ranges and advanced into the active file. Form and return jobs passed. Provider yield alerts remain visible. Full remote restore remains unverified.

Preserve two persistent directories on a filesystem separate from `./logs`. Both have mode 0700 and owner 1000:1000. Provision these before starting Compose on a new host. The capture build uses the local `1.3.4-botpolicy5` base image.

- `/var/lib/leadpipe-identity-journal` holds private raw records until their normal files under `./logs` are synced. Capture flushes each append before responding. Replay and raw backup still use the same paths and checkpoints. Never run two writers on one journal. On restart use the same image and mounts. Recovery verifies the destination prefix and resumes at its byte offset. Preserve both sides on any mismatch. Drain the journal before rollback.
- `/var/lib/leadpipe-identity-edge/identity-access.log` is the current Caddy access log. The transition records are in `rollout-20261222` under that directory. Earlier logs remain in `./logs/edge`. Include all three locations when examining the switch.

Inspect `docker exec identity-pixel-capture cat /tmp/journal.json` for current health. Pending bytes measure copy lag. Retained bytes include the active segment until rotation. Health flags copy stalls at 60 seconds, write stalls at five seconds, errors and 80% capacity. At 1 GiB or the segment limit capture refuses excess writes. Check free space on both filesystems and preserve all outstanding records. A shared storage stall can still delay copying, replay or other services.

The first five minutes after the capture switch had zero requests over one second out of 2,715 across both hosts. Every successful response ID matched its log. Edge access logging could still delay delivery after the recorded request duration. Following the edge change, 180 client probes of the rejected route all returned the expected 404, with 2.5 ms at p95 and 147 ms maximum. See `DEPLOYMENT.txt` for test results and recovery steps.

### December 21, 20:37 UTC — Form and return history caught up

The original seven days through December 21 at 17:10:26 UTC are complete. Worker `1.2.16-form-returns` reached the settled return target twice in succession. At 20:37:27 UTC the target and coverage both reached 19:30:15 UTC. The delay is intentional while the exporter, replays and page evidence settle. Keep the existing worker, progress, original start time and independent publication cursors.

The source reproduced 10,206 form decisions and 16,104 return assignments including 265 after the fixed cutoff at the 20:34 check. In the fixed week 452 of 1,173 competing-provider pages had an exact form winner. Of 41,998 pages with unresolved inputs and no provider email, 622 used the form on that page and 1,764 used a remembered form. The underlying provider inputs retain their original status.

The [API reader instructions](FORM_IDENTITY_API.md) still apply to both feeds. The consumer integration is separate. The additional test-address rules were evaluated offline only. Full remote restore remains unverified. At 20:43 UTC all 18 monitored containers were healthy. The guard passed its scheduled checks again after earlier failures. The separate TD yield warning for Fashion Fabrics Club was present at 20:42 UTC.

### December 21, 18:22 UTC — Return worker deployed

Worker `1.2.16-form-returns` replaced only the idle `1.2.15-bounded-forms` instance. The first return cycle saved 4,000 rules. It still had rules and historical windows to process at 18:23:38 UTC. Check `state/form-health.json` and `state/form-return-health.json` for current progress. The original form job must finish and acknowledge its batches before return coverage can advance across that time. A later form can change the person on that page and subsequent eligible visits. A provider change alone cannot move a remembered browser to a different person.

Keep the fixed return start at 2026-12-14T17:10:26Z. Preserve the native browser-rule and return-progress tables, both form outboxes, independent provider cursor and existing replay checkpoints. The two publication streams have separate commit caps. See [source operations](FORM_IDENTITY.md) and [API instructions](FORM_IDENTITY_API.md). The API consumer is separate. All 18 monitored services were healthy, with no pending outbox files at the first check. Original daily backfill resumed from page 1247. No full remote recovery or standalone signoff.

### December 21, 17:53 UTC — Return schema, adapter and backup guard

The return tables and both read-only views are installed. Backup `1.2.7-form-returns` is live. It checks all three publication streams before a native snapshot. Operational download, raw processing, retention and a read-only guard check passed. The full remote database restore is still outstanding.

At this point the actual worker was `1.2.15-bounded-forms`. The staged `1.2.16-form-returns` service can replace it only between jobs. Check the actual image, scheduler, outboxes and progress before operating. Do not start a parallel worker or edit checkpoints. The two-stream [API contract](FORM_IDENTITY_API.md) supersedes the earlier single-feed guide.

### December 21, 17:37 UTC — Bounded worker live

Worker `1.2.15-bounded-forms` replaced only `1.2.14-identity-forms` at 17:35:54 UTC in an idle gap. It reuses the same outbox and independent cursor. The worker groups at most four pending files and 1,000 distinct pages per publication, with the original 200-page database reads. Per-cycle logs include input events, publication count and publication time. The five-minute provider scan now uses explicit time bounds plus the original exclusive and inclusive cursor pairs. Exact results matched across 6,099 provider rows in three comparison windows.

The first live cycle delivered 233 more choices. At 17:37:15 UTC it still had 131 ready batches and 6 waiting to settle. The initial journal replay verified 42,527 input events within the seven-day cutoff and 16 later events. Keep the form queue, provider yield alerts, clocks and outbox under observation. A single worker startup sample may predate the first completed form job. The persistent TD yield alert also occurred before the rollout.

### December 21, 17:22 UTC — Form publication enabled

Identity worker `1.2.14-identity-forms`, backup `1.2.6-identity-forms` and IP2Company scheduler `2.1.3-identity-forms` replaced only their idle predecessors. The previous images were `1.2.13-pair-reuse`, `1.2.5-progress-throughput` and `2.1.2-discovery`. Root Compose files now reflect the active jobs. Preserve the private handoff in `/var/lib/leadpipe-form-handoff`, both replay histories, independent IP export cursor, `state/form-provider-cursor.json`, pending outboxes, publication histories and all backfill state. Never run another exporter or resolver alongside the schedules.

The authorized history began at 2026-12-14 17:10:26 UTC. The first automatic export picked up 37 events after the initial 42,543. At 17:22:41 the worker acknowledged its first 3 batches. Watch `state/form-health.json`, `logs/identity-forms.log` and `state/monitor.json` for backlog and errors. The monitor confirms persistent issues after two samples. See [source operations](FORM_IDENTITY.md) and [API handoff](FORM_IDENTITY_API.md). Feed grants are installed. Visitor projections remain the API team's work. No remote restore signoff.

### December 14, 20:03 UTC — Daily worker verification complete

The 03:17 scheduled sweep completed at 20:03:19 without retries or a reset.
The new worker handled the last 524 pages. All 2,189,344 checks, 39,536
incremental results and 17,514 replay status writes since the transition
reconciled by job against the database. All 915 original replay files
retained or advanced their offsets. No invalid rows, resolution errors,
pending replay ranges or outstanding publications at completion.

The 13 and 14 December window queries, cursors and counts matched through
page 1,381. Use pages 872–1,379 for whole-job performance comparisons.
Page 1,382 starts a window that ended earlier on 13 December. Over 4,888,650
observations the new worker saved 78 minutes of active time. The detailed
comparisons and limitations are in `docs/OPTIMIZATION-20261214.md`.

Keep watching shared filesystem delays, replay disk reads and provider alerts.
The post-rollout monitor sample had no unresolved or erroneous results at
20:04. Provider alerts varied through the afternoon. No capture, browser,
storage or checkpoint durability changes. Remote restore remains unverified.

### December 14, 14:06 UTC — Operational archive reflects the live release

At the usual hourly wake, a restart of the same backup container refreshed
three stale individual file mounts. It ran the normal scheduled backup once.
All 21 files now have the same device and inode at source and destination.
Verified the downloaded archive checksum and exact content of 18 non-private
files, including Compose, release code, grants, tests and handoff. Its replay
checkpoint has 915 entries, the incremental watermark is 14:02:19 and the
daily sweep had reached page 872. No management credential or experimental
lookup file was included. Raw processing and retention completed. A full
remote database restore is still unverified.

An atomic replacement of a directly bound root file can leave this container
reading the old inode. After deployment changes, check the device and inode
of those mounts before trusting a backup. Preserve the inode for controlled
documentation edits while the backup is idle. If stale, verify no upload or
database backup is active and refresh at a scheduled wake. Directory mounts
already see renamed entries. Keep credentials and state files private.

### December 14, 14:04 UTC — Worker 1.2.13-pair-reuse live

Replaced the sole worker after a clean idle exit, keeping all other service IDs
and the current backfill cycle. The transition was at 2026-12-14T13:57:16.000Z, daily page
871. No progress, replay offset, schedule or outbox reset.

Replay can fetch status for up to 2,000 distinct UUIDs, retaining the existing
500-record acknowledgement boundaries. Event metadata tests the exact key
before the user-agent regex. Forced refresh checks omit the prior read of the
last check timestamp. Every newly processed record still needs acknowledgement.

Only the daily observation sweep may reuse exact positive pairs inside a single
process. Both sources must return exactly one matching row, and generation checks
must agree before and after each batch. On a change or an unreadable fingerprint
the worker reads the full batch and disables reuse for the rest of that slice.
All possible misses, MD5 resolution, fallback imports, first-page associations
and change publication keep their own checks. No new cache files, grants for
system tables, host cron entries or provider changes.

Testing included 146 role tests, 207 checkout Node tests, 35 Python tests and
three isolated initializer passes. See `docs/OPTIMIZATION-20261214.md` for
read-only comparisons, `DEPLOYMENT.txt` for the worker roll-back procedure.
Existing provider failures remain visible. Check deployment and backup notes
above this entry for the later production and recovery checks.

### December 14, 13:59 UTC — Validated worker staged

Compose and the checkout reflect `identity-pixel/app:1.2.13-pair-reuse`.
The actual sole worker still uses 1.2.8 while its scheduler is busy. The view
and its narrow SELECT grant are already live. See later notes or inspect the
running image before acting on a restored operating snapshot. Do not copy
an older checkpoint or launch a second resolver.

The backup daemon has three outdated root-file mounts. An isolated fixture
reproduced this after atomic file replacement and confirmed that restarting
the same container refreshes the files. A checked refresh at a regular wake
is pending. It requires no new image or manual backup.

### December 14, 13:43 UTC — Graph generation check live

The dedicated database now exposes one fingerprint through
`pixel.identity_profile_generation_v1`. The current resolver account can read it.
The lookup is for exact, unique primary and supplement pairs within one daily
slice. The worker remains at 1.2.8 at this step. Full lookups for all misses
remain required. The experimental absent-key file failed its timing test and
has been removed. No cleanup or reseeding of data is required.

### December 14, 12:40 UTC — Consumer health view live

The dedicated `pixel.identity_consumer_health_v1` uses `PREWHERE` and also covers
the page and person lookups. All 12 comparisons with both query caches disabled
agreed, including the Dec 9 row-limit failure. Median logical reads fell from
52.24 MB to 46.4 KB and median elapsed time from 107 to 5.8 ms. The isolated
upgrade and rollback kept the grant and detected both codes 158 and 307.
The live worker account read the updated view. No application or data change
was required. See `DEPLOYMENT.txt` for the private rollback SQL. The worker
still runs 1.2.8 at this step.

The adjacent ten-minute guard samples had 506 of 5,987 versus 249 of 6,579
successful requests over one second. Guard journal commit waits disappeared.
All remaining 323 responses at least 250 ms long overlapped an append thread
waiting on the filesystem transaction lock. Traffic and storage load vary.

### December 14, 12:24 UTC — Guard heartbeat optimization live

Only the guard changed, to `identity-pixel/app:1.1.5-guard-heartbeat`. The timer uses
`atomicObservation` for the transient heartbeat. The audit completion and failure
snapshots remain in the same serialized queue with durable replacement, as do the
hourly and latest report writes. All v5 probes passed in the isolated comparison and
again live, with 432 refusals and two browser controls. Four alternating pairs of
image tests took heartbeat p95 from 10.20 ms to 0.95 ms, with 320 periodic syncs
removed in 160 writes and all audit syncs retained. These timings measure the test
filesystem. Live timing samples and rollback inputs are in
`migration/optimization-20261214/`. Roll back only the guard as in `DEPLOYMENT.txt`.
All seven other container IDs stayed constant. Backfill experiments in the checkout
are separate from this deployment. No checkpoint reset or standalone sign-off.

December 10, 15:05-15:09 UTC — Policy v5: scraper request shapes, a second CN scanner farm, two agents.

Requested by the owner: "block clear scrapers with no identity or bots". Every rule was checked
against all retained data (raw_requests from Nov 10, payloads from Nov 8) for identity yield.
  Headers:script-scraper  GET /sync/resolve, Chrome-family UA (Chrome>=80, not iOS), Accept
                          text/html... (page navigation) and no Sec-Fetch-Site. ~10.3k loads/day
                          from rotating IPs (BR/US/SG/HK/AR), 134 sites. 30 days: 284,936 IP+UA
                          pairs only ever sent this shape; 2 of them were ever identified.
  Headers:renderer-139    exactly Chrome/139.0.7258.139, no client hints, no Sec-Fetch, no Referer.
                          30 days: 3,133 loads, 685 IPs, 0 identities.
  Network:cn-scanner-farm-2  202.46.61.0/24, 202.46.62.0/24. 30 days: 11,312 loads, 0 posts, 0 ids.
  Tokens CodeStringers-research (0 identities), SendsitiveBot (1 identity in 28 days).
Shape rules judge the request, not the IP: a real browser on the same address passes. The JS
rules were replayed over 24 h of live GETs before rollout: 10,259 + 349 blocked, 0 identified;
224,742 normal loads passed. NOT blocked (identities found): Chrome 133.0.6943.141 without hints
on residential IPs (24 real identities), and "desktop Chrome without hints and Sec-Fetch" in
general (51 identified pairs). Existing results/feed rows are untouched.

Images (worker unchanged on 1.2.8-botpolicy3; it keeps the v3 token list, and capture now refuses
the two new agents so no new observations of them arrive):
  capture   identity-pixel/app:1.3.4-botpolicy5  sha256:042184ba329f0388c800c3273493c9c3e549798da25b9901efd7aaafd0f11c68
            = 1.3.3-botpolicy4 + src/bot-policy.mjs, src/bot-networks.mjs, src/server.mjs, scripts/bot-guard.mjs
  bot-guard identity-pixel/app:1.1.4-botpolicy5  sha256:3fb8b8e27510baf719c15e46b5a27a070c3df7306beaf25a2838c0902617f75f
            = 1.1.3-botpolicy4 + src/bot-policy.mjs, src/bot-networks.mjs, scripts/bot-guard.mjs
Per-file image diffs confirm only those files changed. Tests 189/189 locally; capture image
187/189 (same 2 failures as v4); bot-guard image adds one failure, the new capture-level test,
because it carries an older server.mjs it never runs (its pure rule assertions pass).
bot-guard now probes each shape rule too: 432 probes. Rollout: candidate healthy 15:05:18 and
verified (432 blocked, 2 controls, realistic Chrome 200); edge to candidate 15:06:36 (Caddy
admin /load); capture recreated 15:06:58-15:08:06 and verified; edge back to deploy/Caddyfile
15:08:15; candidate exit 0, removed, journal logs/requests-20261210T150519033Z-7-1.jsonl kept
and ingested; bot-guard 15:08:44 (432 blocked, 0 candidates). Edge 15:05-15:11: no 5xx. First
minutes: real script-scraper and cn-scanner-farm-2 traffic refused. Worker caught up throughout.
Rollback: migration/bot-policy-v5-20261210/compose-before.yaml (+ before/ sources), same
candidate-and-edge swap. Evidence: migration/bot-policy-v5-20261210/. No readiness marker.

December 9, 14:19-14:20 UTC — Policy v4: behaviour-proven automation networks and a reload-loop limit.

Requested by the owner after a per-IP behaviour review: block what is certainly not human.
Capture now also refuses identity-path requests (403, body unread, audit label only, no IP
recorded) when CF-Connecting-IP falls in src/bot-networks.mjs BLOCKED_NETWORKS:
  cn-scanner-farm   222.141.5.0/24 (80 IPs, 201k loads/28d, 182 sites, 24/7, no client hints)
  sg-scanner-farm   31 /24s in 43.172.194-198, 43.173.173-182, 161.120.171-188 (~100 identical IPs each)
  meta-crawler      2a03:2880:f800::/40 (0 identity posts; other Meta ranges with real FB-app agents NOT listed)
  iqor-monitor      5 IPs used only by one Linux Chrome agent loading iqor.com every minute, 168/168 hours
  spacewell-burst   3 IPs, ~900 loads/hour, Chrome 114, no hints
  hintless-multisite-chrome 78 IPs (205.169.39.x, GCP 34/35/136.x, AWS): desktop "Chrome" that never
                    sends client hints, >=30 loads and >=10 different sites in 7 days.
And a reload limit: more than 1,000 GET /sync/resolve of one site (Referer host) from one IP in a
rolling hour blocks that IP+site for 24 h (in-memory per capture process; resets on restart).
Evidence: 154.7.70.236 looped 55,754 loads (3,417/h) on one site Dec 5-6, producing 55,739 results
for ONE person (7.7% of the week's successes); 154.30.107.184 looped faqs.ably.com (1,386/h). The
busiest human-looking IP+site peaked at ~620/hour. Neither loop IP is listed; the limit covers them.
Not blocked (not provably automation): Google infrastructure ranges (possible VPN users; the
"pageburst" renderer there is NOT yet in the name list), Apple 17/8, 98.158.230.0/23, Azure ranges in
general, dealership offices, developer testing (kiko, reflex, leadpipe office), residential PL IPs,
and the general "Chrome without client hints" rule (18k IPs with 1-3 loads each: unprovable).
Existing results/feed rows (incl. the 55,739 duplicates) are untouched.

Images (worker unchanged on 1.2.8-botpolicy3; its resolver SQL did not change):
  capture   identity-pixel/app:1.3.3-botpolicy4  sha256:a66f274afe2738716ee88549b4be916241967de42c3247e43d3f7524df1db51e
            = 1.3.2-botpolicy3 + src/bot-policy.mjs, src/bot-networks.mjs, src/server.mjs, scripts/bot-guard.mjs
  bot-guard identity-pixel/app:1.1.3-botpolicy4  sha256:0641b78879137ff9cb1d72b0e55a19386a60eec01641e78d5752bc9634378adc
            = 1.1.2-botpolicy3 + src/bot-policy.mjs, src/bot-networks.mjs, scripts/bot-guard.mjs
src/server.mjs was HEAD's file (identical to the running capture's) plus only the bot checks.
Tests 187/187 locally; capture image 185/187 with no new failures; bot-guard image fails the two
capture tests because it carries an older server.mjs it never runs.
bot-guard probes one address per network per host (422 probes). Rollout: candidate-and-edge swap
14:19:29-14:19:42, candidate exit 0 and removed; bot-guard 14:20:05. In the first 5 minutes real
traffic was refused from every listed network. Rollback: migration/bot-policy-v4-20261209/compose-before.yaml.

December 9, 12:38-12:41 UTC — Bot policy v3: automation that does not call itself a bot.

Requested by the owner after a four-week traffic review. Agents whose User-Agent lacks
bot/crawler/spider never reached the hourly review list. v3 adds 101 tokens (199 total) and
six exact whole-User-Agent values: '' (missing/blank), noua, node, Ruby, Google, unknown.
Newly blocked in the prior 28 days: 145 distinct agents, 61,621 requests (46,926 POSTs), each
mapped to an intended rule. Largest: SimGym/1 16,966; Chrome-Lighthouse 16,098; PTST
(WebPageTest) 7,469; GoogleAgent-Chrome 2,977; node-fetch 2,341; noua 2,298; GoogleOther 1,698;
Claude-Agent 1,280; RSiteAuditor 1,252. Includes AI agents/fetchers (Claude-User, Claude-Agent,
Perplexity-User, Bedrock AgentCore, Firecrawl...), consistent with ChatGPT-User in v1.
Their identity yield was small: ~300 successful results in 28 days of ~3.16M.
Deliberately still allowed: Ecosia, DuckDuckGo, Yahoo apps, Facebook/Instagram/Shop in-app
browsers, Phantom wallet, MaryJaneOS, DeepSeek desktop, bare "Mozilla/5.0", the TikTok
local_test agent, Brightbot, CenterBot, and our own IdentityGuardProbe control.

bot-guard now also probes the exact values (410 probes per run) and its review filter is
widened (scan|audit|research|check|monitor|preview|fetch|lighthouse|agent|python|curl|http|
test|very short UAs...) so agents like these get listed. Still review-only, never auto-blocks.
Test request helpers now send a browser User-Agent (a request without one is blocked).

Images, each = previous image plus only src/bot-policy.mjs and scripts/bot-guard.mjs:
  capture   identity-pixel/app:1.3.2-botpolicy3  sha256:7549ad92e2e546d5151ef4b10f87631dd63c15fc0780cc42a096298c8e1e859b  (was 1.3.1-botpolicy2)
  worker    identity-pixel/app:1.2.8-botpolicy3  sha256:30f7042e08bf37c0998239fd97b65f2481b424bdcf65e96cc7d68f3c637c0348  (was 1.2.7-botpolicy2)
  bot-guard identity-pixel/app:1.1.2-botpolicy3  sha256:aa840bb42de180fdaa61c0f584d0842d291437a3ed925b7b1b0c92da7ce2ebce  (was 1.1.1-botpolicy2)
Tests 184/184 locally; in-image failure sets identical to v2 (code absent from base images).
Rollout: same candidate-and-edge swap via the Caddy admin API (edge on candidate 12:38:53,
back on capture 12:40:05, candidate exit 0, removed; its journal file is preserved).
bot-guard 12:40:29: 410 blocked, 2 controls. Worker recreated 12:40:51 with outbox empty; the
interrupted backfill slice retried 12:55:58 as designed (pages 749 -> 752, errors 0); resolver
windows 12:41-12:56 errors 0. Cloudflare unchanged (origin enforcement judged sufficient by the
owner). Rollback: previous images in migration/bot-policy-v3-20261209/compose-before.yaml.

December 9, 12:05-12:07 UTC — Bot policy v2: 89 more self-declared automation signatures blocked at origin.

Requested by the owner: block every agent that is certainly a bot. Source: the 671 hourly
bot-guard reports since Nov 11 (99 distinct crawler-like User-Agents, never promoted before).
Policy declared-automation-20261209-v2 has 98 signatures (v1: 9). 97 of the 99 observed agents
now match (about 103,900 candidate requests in four weeks; AITrainingBot 78,888, SEOUtilsBot
15,818). Left out as not certain: "Brightbot 1.0" and "CenterBot/1.0". Only src/bot-policy.mjs
changed (plus its test); no IP block, no heuristic, nothing retroactive.

Images, each = its previous image plus only src/bot-policy.mjs (per-file hash diff in evidence):
  capture   identity-pixel/app:1.3.1-botpolicy2  sha256:c98eb52232af2f8d1703cd842f3bfa5eac54b9310f0e6c640297dcdff3a635c6  (was 1.3.0-delivery)
  worker    identity-pixel/app:1.2.7-botpolicy2  sha256:4d7256b7ba766a029fe7e477c2896115a14c19ff9d56c08d06bb74c057c4eab8  (was 1.2.6-publication-alert)
  bot-guard identity-pixel/app:1.1.1-botpolicy2  sha256:e1e596af5f5b05e9133a22af5ff60cea5a3f4a61d8bb8c8860f9e50c82218ed3  (was 1.1.0-botguard2)
compose.yaml pins all three. The capture build args in compose.yaml still describe 1.3.0;
a compose build would NOT reproduce these overlay images.
Tests: 184/184 locally. In the images: capture 182/184, worker 181/184, bot-guard 135/154; the
failures are tests for code each base image does not contain (as before); the three
bot-policy tests pass in all three.

How it was rolled out:
- Capture: temporary candidate (docker compose run, same mounts/env) verified with 196 blocked
  probes + 2 browser controls; edge switched to it at 12:05:03 through the Caddy admin API
  (POST /load inside the edge container; the caddy CLI fails there with "newosproc"); canonical
  capture recreated 12:05:26; edge switched back 12:05:44 to the unchanged deploy/Caddyfile;
  candidate stopped with exit 0 and removed. Edge log 12:05-12:06: no 5xx. The candidate's
  journal file logs/requests-20261209T120422074Z-7-1.jsonl is preserved for replay.
- bot-guard recreated 12:06:14: first run 196 blocked probes, 2 controls, 0 candidates.
- Worker recreated 12:06:52 with the outbox empty. The daily:2026-12-09 backfill was mid-slice:
  that slice was interrupted (backfill-schedule last_failure 12:06:50, exit 128) and retried at
  12:22:00 as designed; pages 725 -> 728, errors 0, cursor/progress preserved, no checkpoint reset.
  Resolver windows at 12:07, 12:12, 12:17 and 12:22 completed with errors 0.
- The new SQL pattern ran against the dedicated ClickHouse (hourly audit query, 78 ms).
- Real traffic: 49 Lightpanda requests were refused in the first 20 minutes.

NOT DONE — Cloudflare. No Cloudflare credential was available, so the 89 new signatures are
refused by capture (403, body unread, audit record only) instead of before origin.
Proposed rules: deploy/bot-policy-cloudflare-pending-20261209.json (unapplied).
deploy/bot-policy-cloudflare.json remains the inventory of what is deployed there.

Rollback: pin the three previous images in compose.yaml (copy: compose-before.yaml in the
evidence folder), recreate worker and bot-guard individually, and swap capture with the same
candidate-and-edge steps. Evidence: migration/bot-policy-20261209/. Read docs/BOT_PROTECTION.md.
No readiness marker was created; standalone sign-off items are unchanged.

December 7, 14:52 UTC — Receipt trial stopped for new page loads.

Through 14:50:11 UTC, 42/53,961 reported positives lacked payloads with receipts
versus 7/53,850 with beacons. The canonical capture now mounts deploy/pixel-beacon.js
(the verified pre-trial template). The 1.3.0 server still serves receipts to open pages.
Candidate and canonical browser probes passed. The scheduled report includes the
trial and any in-flight trial runs after the stop. Treat subsequent new runs as legacy.

December 6, 17:17 UTC — Capture delivery trial is live

Capture runs identity-pixel/app:1.3.0-delivery. Eligible randomized runs are
split approximately 50/50 between identity delivery receipts and legacy beacon.
The worker, bot guard, database and provider integrations retain their existing
deployment. See docs/DELIVERY_RECEIPTS.md for the exact image, retry semantics,
comparison query, 24-hour follow-up, and capture-only rollback. No final uplift
claim has been established.

December 6, 12:02 UTC — Dedicated identity reader tuning

External payload and verification reads were exceeding the caller's 2 GiB limit.
The identity_reader account now clamps distributed reads to 512 rows per block and
two threads. The account retains readonly=2 CONST and the existing row/byte scan
defaults. deploy/reader-memory.sql is applied by the generated bootstrap. The
database accepted the change live. Two formerly failing SELECTs passed direct
replay, and both query shapes passed through the host reader bridge with the
original caller memory and time limits. No service restart was necessary.

Provider audit from 00:31:42 through 11:58 UTC counted 10,076 LI errors in
51,486 starts, 8,726 TD errors in 51,250 starts and 4,694 FXF errors in 51,347
starts. On lindas.com, 4,077 LI script errors and 4,014 TD fetch failures were
recorded. A controlled Chromium visit completed all three legs with empty
responses on lindas.com and certifiedrate.com. Motorsportsland had no observed
leg starts on the diagnostic visit. Dankley reproduced site CSP blocks for all
three providers. Its site owner can add https://b-code.liadm.com to the effective
script-src-elem directive and https://a.usbrowserspeed.com and https://alocdn.com
to connect-src on pages where these integrations are enabled, then retest with
the site's normal consent flow. Existing policy and consent controls apply.
Provider error-rate improvement remains unverified. Aggregate counts and the
browser probe are under migration/reader-provider-audit-20261206/.

LOOKUP EXPANSION AND REQUESTED BACKFILL COMPLETE — 2026-12-06T00:59:56.950Z.

Final image: identity-pixel/app:1.2.3-efficient-schedule,
sha256:aa7a624fb136f4f49cd2781f7d0d3bcf82783dd14be60ce487ea3534d28ad9db.
179 exact-image tests passed; independent reviews, live canary and full recount
passed. 52 acknowledged pages processed 510,813 results: all success, zero errors.
All 510,789 frozen result IDs are present/resolved with unchanged observed_at and
custom_params; no frozen status regressions. Completion and cursor/scheduling
state are genuine, preserved in state/backfill-request-progress.json and schedule.

Verified hash gains: 135,428 MD5 +1 SHA256 =135,429, all hash-verified EMAIL matches,
zero additional full profiles. The frozen Nov20–Dec5 CSV has 469,910 HEMs total:
92,597 unmatched BEFORE; 73,819 AFTER =49,975 MD5 +23,844 SHA256 (18,778 recovered).
Frozen all-time baseline: 3,121,952 HEMs; 641,989 unmatched BEFORE, 506,560 AFTER
=332,939 MD5 +173,621 SHA256. New traffic is separate: 2,354 additional HEMs,
including 378 unmatched. Current totals as of01:00UTC: 3,124,306 HEMs,506,938
unmatched =333,185 MD5 +173,753 SHA256. Do not mix these populations.
Evidence: migration/lookup-expansion-20261205/recounts/20261206T010000Z/summary.json.

Both owned verified lookup indexes have 20,013,581 pairs, matching checksum
14986490949527761300; future verified crack inserts feed both through MVs.
Original graph/bridge/shared sources and browser/provider behavior are preserved.
Only resolver enrichment changed; capture never performs graph lookup.

The temporary targeted graph-miss cache was proven by complete successful scans
of both profile sources (135,428 canonical hashes; zero ANY-row matches). Its
schema/view/parts/registry fingerprint is unchanged after the full recovery.
IDENTITY_BACKFILL_GRAPH_MISS_TABLE is now REMOVED from Compose; the completed
request marker remains. Runtime worker resumed healthy at01:03:04UTC on the
same final image, with the temporary graph-cache environment removed. Snapshot
20261206T010202Z reached BACKUP_CREATED with matching before/after publisher fences;
its paired pre-snapshot operational archive is identity/operational/20261206T010154Z/state.tar.gz.
Native backup completed in B2 at01:16:45.746709UTC: 7,225 files,
4,505,171,784 physical incremental bytes, acknowledged metadata and final manifest.
The active job is absent and the one-off uploader exited0. Regular backup resumed
on backup:1.2.5-progress-throughput, exact image
sha256:8718af63e2c4e8b180cf185f70cd7de4d71db087840cba0753b2642b3f2043c2.
25 exact-image tests passed. Sixteen uploads and durable progress commits every
256 files/30seconds replace the prior32/5; only health snapshots omit fsync.
The preserved upload resumed01:08:54 and completed01:16:45 including durable final
publication, not a fresh-run benchmark. Remote-only isolated restore PASSED at
01:24:35.677879UTC through24 chain members: registry5 rows/checksum
15231718597169388120 and canary2 rows/checksum15963445422772524825 match live.
Both new lookup indexes are present in native metadata/data. The selective audit
needed five one-byte cross-table deduplication dependencies from older bases;
these were fetched/hash-verified before the successful retry. Both test databases
were UUID-guarded and removed; production tables were untouched. This verifies
small-table restoration and chain access, not a full production database restore.
All eight runtime services were healthy at01:17:59UTC; provider-yield alerts remain.
Evidence: migration/lookup-expansion-deploy-20261206/final-backup-complete.json;
migration/lookup-backup-restore-20261206/lookup-restore-20261206T011733Z-7d7168d6/retry-28ee7f98/summary.json.

Runtime tuning: 10,000 rows/page and batch; HOST4threads/16GiB query memory,
8192-row blocks/4MiB query size/64MiB HTTP response buffer. Synchronous inserts and
wait_end_of_query preserve ACK semantics. Health snapshots use atomic private
replacement without fsync; every actual schedule transition, checkpoint and outbox
remains fully synced. Identical schedule snapshots skip redundant writes only.
ClickHouse container16CPU/128GiB, server query-memory cap64GiB; no global VM change.

Private state holds the 67 extra verified pairs, 135,429 recovery targets and
full negative proof/cache snapshot. Restore ALL backfill progress/schedule files
from an operational archive BEFORE the selected native snapshot; never pair a
later completed_request with older data. Incremental/ingest checkpoints also obey
that rule. The original source checkpoints were never reset to hide lag.
No standalone-ready marker was manufactured. Full DB restore rehearsal remains
separate. Existing provider-yield alerts remain visible; this does not repair
upstream browser/provider yield. See docs/LOOKUP_EXPANSION_2026-12-06.md.

BACKUP UPDATE LIVE — 2026-12-05T22:21:31Z.

Only backup was recreated on identity-pixel/backup:1.2.4-fast-retention,
sha256:2996012b95dfd30c267214ef130290abb473d603c5658768590c4fc6871f2c9c.
Snapshot 20261205T204357Z completed remotely at 22:27:43 UTC: 9,568 files,
27.77 GB physical incremental data, metadata and completion manifest verified.
It finished 22 minutes after parallel uploading began, including tuning restarts;
the bulk phase measured 124 MB/s. Nineteen isolated backup tests passed.
Cleanup removed 243.22 GB: 533 replayed/archived raw journals and two unreferenced
failed snapshots. Audited paths were confirmed absent; disk fell from 85% to 84%.
A small table restored from an isolated B2 download through all 23 completed
chain members matched live count (3) and checksum (1149623403390916454).
The verification database was removed. Full production database restore rehearsal
and standalone sign-off remain outstanding; no readiness marker was created.
Details: docs/BACKUP_IMPROVEMENTS_2026-12-05.md.

Tunnel health checks hit the 128-thread/process cap (Go newosproc/errno 11 while
the tunnel already used 102 threads). Raised only its live pids limit to 256 and
persisted in Compose, without restart/recreation. Readiness recovered and
consecutive checks passed. Resolver backfill timeouts and
scheduler blocking remain unresolved even when worker health briefly recovers.
Provider data, browser-policy failures and recommendations are documented in
docs/PROVIDER_REVIEW_2026-12-05.md.

Guarded cleanup now owns only this project's logs/failed native snapshots:
seven-day raw retention requires exact successful replay plus local hash and
remote-object verification. Terminal failed/cancelled native snapshots must be
older than seven days and unreferenced. Completed bases and remote objects are
never automatically deleted. See DEPLOYMENT.txt and scripts/backup.py; evidence
is in migration/backup-improvement-20261205/. Do not start a second backup writer,
reset active upload state, or broadly recreate services. Capture/worker/database/
bridge deployment and checkpoints were not changed by this update.

PERMANENT READER-BRIDGE RECOVERY LIVE — 2026-11-20T10:32:12.776356+00:00. Supersedes older bridge/IP instructions below.

External consumers KEEP the existing 100.106.15.79 endpoint, ports and credentials.
Host identity_pixel_destination now targets fixed 127.0.0.1:19000, served by the
new Compose-owned identity-pixel-reader-bridge (HAProxy 3.2.27 Alpine, digest pinned).
HAProxy follows Docker DNS clickhouse:9000 and automatically recovers when the
backend is absent, recreated, or assigned a different IP. No remote-server change
or IP-rewriting job is required. This is an inbound compatibility adapter only.
The database remains internal-only; the proxy publishes only on host loopback.

Dedicated ClickHouse was recreated at 10:29:52 UTC with the same image, data/config
mounts, limits and UID/GID. The live Docker endpoint NOW explicitly reserves
172.30.88.5 (IPAMConfig.IPv4Address verified), matching Compose. Capture, ingress,
and unrelated databases were NOT recreated. The sole worker and backup were
stopped briefly and restarted at 10:30:10. Resolver/backfill checkpoints were
unchanged during the pause; no resets, data deletion, grant changes or second
resolver. All eight owned runtime services returned healthy.

Validation: actual reader results/change-feed/commit queries recovered after the
DB recreation without another bridge edit. A separate isolated integration test
passed missing-backend startup, backend loss, replacement at a DIFFERENT IP and
proxy restart. Native reader port is reachable on 127.0.0.1 and not on the Tailscale
interface. All 494 captured HTTP records from 10:29:30 through 10:30:15 are present
in raw_requests and have complete ingestion status. Replay recovered 41 buffered
records, zero failures/pending ranges. First resumed resolver: 140 inserted,
113 success, 27 notFound, zero errors. External reads resumed; full downstream
application backlog completion is not claimed. Existing provider alerts remain.

Both proxy and database use restart: unless-stopped. This fixes IP-address drift;
it does not guarantee uninterrupted queries during arbitrary database/host failures.
No whole-VPS reboot was performed, no host cron added, no shared network recreated,
and no standalone-ready marker fabricated. Full backup/restore sign-off remains
separate. Read docs/READER_BRIDGE.md for architecture, health checks and restore.
Private evidence/rollback: migration/reader-bridge-permanent-20261120/.

--- Earlier observations retained ---

LIVE READER-BRIDGE REPAIR — 2026-11-20T10:20:11.230922+00:00. Supersedes older fixed-IP statements below.

The Tailscale endpoint 100.106.15.79 is this host (intentmax-server). Its host
ClickHouse was healthy, but the inbound identity Distributed-table bridge still
pointed at 172.30.88.2:9000. Following the November 17 22:35 UTC host/container
restart, that address belongs to identity-pixel-capture; the healthy dedicated
ClickHouse is currently 172.30.88.5. Runtime Docker IPAMConfig is null (dynamic).
The host query log recorded 15,925 failures mentioning the old address between
November 17 22:36:01 and November 20 10:19:02 UTC, including diagnostic queries.
These are query failures, not a count of lost events or unique visitors.

Repaired only the host field in secrets/host-reader-bridge.xml and the installed
/etc/clickhouse-server/config.d/identity-pixel-compat.xml to 172.30.88.5, then ran
SYSTEM RELOAD CONFIG on host ClickHouse. No container/database was restarted,
no reader checkpoint changed, and no shared tables/accounts/grants were removed.
Host compatibility reads for identity_results_v1, identity_changes_v1 and
identity_change_commits_v1 all passed afterward; cluster connection errors were
zero. Capture/replay/resolution remained healthy, with no pending replay ranges
and zero errors in the latest resolver window. Provider yield/error alerts remain.
By 10:20:27 UTC, the host query log showed 162 completed external identity
reads after repair, with no external query exceptions in the checked interval.
A local broad freshness diagnostic hit the existing 10-million-row read limit;
that was not a connection failure and no limit was changed. Complete downstream
application backlog recovery is not yet verified.

compose.yaml now declares 172.30.88.5 for future controlled reconciliation.
IMPORTANT: this file change does NOT pin the currently running Docker endpoint.
A future controlled network/container reconciliation is still needed to install
that static reservation; another daemon restart may otherwise move the address.
Before restarting/recreating anything, verify actual Docker addresses, preserve
checkpoints/outbox and backups, and keep the bridge synchronized. Do not broadly
recreate this stack. Private rollback copies and repair evidence are under
migration/reader-bridge-repair-20261120/. No standalone readiness marker was made.

--- Earlier observations retained ---

LIVE VERIFIED BOT-PROTECTION UPDATE — 2026-11-11T10:54:52.395420+00:00. Supersedes older image/health observations below.

Capture, sole worker and new hourly bot-guard are LIVE on
identity-pixel/app:1.1.0-botguard2, exact image
sha256:005ebb2257d82c206ef05f439999d5b9cea80f5ee3e3f9b28a537857a5c543e0.
Source is main 2bddda5 plus uncommitted bot-protection changes; the image label
explicitly says working-tree. All seven owned services were healthy at verification.
Backup remains cutover3; ClickHouse/backup/tunnel were not recreated. Own edge is
back on capture:8876. Both temporary candidates exited cleanly and were removed;
bind-mounted JSONL is preserved. No second resolver or host cron was added.

Reviewed crawler signatures, including OAI-SearchBot, OAI-AdsBot, GPTBot and
ChatGPT-User, are blocked on both identity hosts at Cloudflare and before capture.
The resolver excludes matching historical observations; existing result records
are preserved. This is conservative signature filtering, not proven 99.9% bot
classification. Unknown candidates are queued for review, never auto-promoted or
IP-blocked. Read docs/BOT_PROTECTION.md for scope, hourly service and rollback.

The first botguard1 resolver attempt exposed a ClickHouse aggregate-alias error.
It was stopped, fixed with a qualified column in botguard2, and validated against
the actual source database. The new worker then completed two checkpoint windows
with zero error results, caught up to 2026-11-11T10:51:43Z at 10:53:59Z. Previous
checkpoint/outbox/backfill state was preserved, never reset. Daily backfill is
running with the original schedule still pending completion; it can delay later
incremental cycles. Provider/yield warnings remain visible and are not fixed by
bot filtering. Do not describe the full pipeline as permanently caught up.

The exact botguard2 image passed all 129 tests. Live source candidate and metadata
queries passed. Hourly guard passed 18 blocked probes and two browser controls;
latest successful check 2026-11-11T10:53:43Z. Twelve final public probes passed,
including ten bot rejections and two normal-browser responses. Private evidence:
migration/bot-guard-rollout/. Historical investigation:
docs/PIXEL_FETCH_REVIEW_2026-11-11.md (four OAI-labelled prior result IDs retained).

Full B2 remote backup/restore-chain validation and final standalone sign-off are
still PENDING. No readiness marker was created. Preserve shared originals, all
logs/checkpoints/outbox, and existing owner edits. Regenerate secrets/bot-guard.env
with the normal private configuration during restore; do not print credentials.

--- Earlier observations retained ---

LIVE VERIFIED UPDATE — 2026-11-11T00:33:51.433764+00:00. Supersedes older observations below.

Runtime cutover is LIVE. Source capture/worker use feed6 (code58924fd), backup
uses cutover3 (code69dcf2b). All six owned runtime services are healthy. Source
main is2bddda5; only the original three dirty owner files remain. Normal source
resolution is caught up, taking roughly12–16seconds per five-minute cycle.
Resolver/replay errors are zero in the confirmed runs. The rotating128-key
monitor sample has zero unresolved/error results and zero consumer scan failures.
Provider error/yield warnings still exist and remain visible for investigation.

API feed is LIVE atb7d45b6, with flag persisted in Infisical and host environment.
All seven API services are healthy;5,284unit +2,221integration passed,18existing
skips. Source intake collected20,000publications in about30seconds and correctly
paused/refilled at its bound. Matching acknowledged2,000publications and wrote
1,581link updates in its first two cycles; it is still draining backlog behind
builder readiness/event matching/profile writes. Do not claim whole-pipeline
catch-up is complete or all identity conflicts/provider failures are fixed.

The supervised native retry completed; its transient user unit is inactive.
Current native job20261111T001425Z is still copying, with its ID and older replay
checkpoints preserved. Its initial publisher-pause snapshot was verified and
attached before upgrading backup code. Future retries verify quiet results/feed/
commit versions and empty outbox before accepting snapshots; inconsistent or
unknown snapshots cannot upload. Actual backup-role fence and own-query cancel
checks passed. Eight tests passed in the exact cutover3 image. Cap128MiB/s,
future execution budget24h; current initial job retains its prior6h budget.
Operational archives were downloaded/hashed and raw snapshots uploaded. Full
remote database completion and complete restore-chain validation are PENDING.
No standalone-ready marker is fabricated. Keep originals and partial native jobs.

Temporary candidate/replay/recovery containers were removed; the stopped buffer
was also removed only after verified drainage and preserved bind-mounted logs.
No recurring host cron was added. Only the canonical worker owns resolution.
Read docs/CUTOVER_2026-11-10.md, docs/STANDALONE.md and docs/CHANGE_FEED.md for
recovery. Preserve all checkpoints/outbox/JSONL, shared DBs/grants and networks.
Use SSH IdentityAgent=none with the explicit key if the local SSH agent stalls;
that agent timeout did not mean the source server was down.

--- Earlier observations retained ---

LIVE UPDATE — November 11, 00:15 UTC. Supersedes older status below.

Capture AND sole canonical worker are LIVE/HEALTHY on app feed6, exact image
f22f737fb2f566fb6cea97e26e49243e6929fb77d5b3ef8a8a2f81e341d64afa, code58924fd.
Source resolver caught up at23:59 with zero errors; subsequent five-minute passes
take12–15seconds with acknowledged checkpoints and no resets. Dataset and feed
baseline verified; buffer finite frontier fully replayed; reader compatibility
cut over with old physical data/original grants preserved. Source main2eff0c1.
Public edge upstream is capture:8876. Temporary candidate drained/removed.
Old stopped buffer is retained for rollback; it is not an active writer.

DO NOT START ANOTHER RESOLVER. Worker owns replay/resolution/monitor/backfill.
Private source-cutover-verification.json verifies all five live source services,
fresh traffic, empty outbox, preserved buffer frontier and reader compatibility.
All126 app-image tests passed,5 backup-image tests passed. Exact UInt64 primary
matching and status-first lookup improvements are live. Current scoped backup
profile is21600seconds/128MiB/s; normal account query bounds remain120seconds.
Actual backup-account settings and10krow restore fingerprint were verified.

BACKUP REMAINS INCOMPLETE. Initial225527 timed out; failed job/files preserved.
Next234949 competed with live reads. Its daemon was STOPPED and its specific
native query cancellation was accepted; large native file copies are still
draining before terminal cancellation. DO NOT RESTART CLICKHOUSE TO FORCE IT.
The named transient user unit identity-pixel-capped-native-retry.service owns
one capped retry. It waits only for that exact job to become terminal, preserves
failed state, briefly pauses the canonical worker, recovers any outbox, starts
and verifies a fresh quiescent capped snapshot, then restores worker in finally.
If the old snapshot completes first, it resumes the existing verified upload.
Inspect systemctl --user status / journalctl --user -u for this exact unit,
migration/capped-native-retry.py, migration/capped-native-retry-result.json,
and state/backup/health.json. Do not launch another backup/controller manually.
No recurring host identity cron was added. Full remote completion and final
standalone-ready sign-off remain pending; original data and partial files stay.

API is currently on the separately deployed Everyinfra997b9aa. Only the identity
flag was changed in its host environment/Infisical; the guarded b7d45b6 release
is still running all required tests before live recreation. Do not call API
feed active until its actual worker says change-feed and business checks pass.
Source publication stays enabled. No customer pixel reinstall is required.

Read docs/CUTOVER_2026-11-10.md for measurements, current recovery and boundaries.
Preserve shared databases, grants, networks, all checkpoints, JSONL and outbox.

--- Earlier observations retained ---

LIVE UPDATE — November 10, 23:50 UTC. This supersedes older status below.

All graph/history/capture data and 9,081,192 baseline results/feed were verified.
Owned capture now runs healthy feed6, image f22f737fb2f566fb6cea97e26e49243e6929fb77d5b3ef8a8a2f81e341d64afa,
code58924fdaaf3f343e6a596ce00a93f2c00e44891f. Both public hosts use own edge/tunnel,
upstream capture:8876. Candidate was drained/removed; old stopped buffer is retained.
Old physical results and shared original databases remain preserved. Scoped API
compatibility readers now reach owned results/feed/commits, with original grants.

The finite old buffer frontier was fully replayed before resolver continuation,
zero pending ranges. Sole manual feed6 resolver is catching up; canonical worker
remains stopped until that run exits. Check migration/resolver-catchup-feed6-1.log
and state/progress.json, never start a second resolver or reset a checkpoint.
New status-first reads measured 6,648 ->377 ms on 1,000 actual IDs, full status
parity and 96% fewer bytes. Exact UInt64 primary lookup fixes a verified JavaScript
rounding false miss; cache algorithm revision invalidates old misses. All126 app
image tests passed. Bounded prior-window recheck finished with zero errors and
no new identities in that interval. Installed customer pixels need no change.

API remains results mode until source catch-up/business verification and guarded
API flag release. dataset-ready.json is legitimate; final standalone-ready is
absent. Do not fake readiness or rerun bootstrap over live publication history.

Initial native backup FAILED the inherited 120-second execution limit. Failure
job and partial files are preserved; full remote database backup is incomplete.
Operational and raw backups succeeded. Scoped backup timeout migration applied:
backup account21600 seconds, normal accounts remain120. New tested backup image
cutover2/56e4e26 passed5 guard/recovery tests and real10,000-row backup/restore
full-field parity. It preserves terminal failed jobs then permits fresh retry;
missing native status still fails closed. Operational/database manifests now
preserve older ingest checkpoint too. Fresh full snapshot is next while the sole
resolver is stopped between runs; retain originals until completed/verified.
Do not broadly reconcile Compose or delete original shared data/grants/networks.

--- Earlier observations retained ---

LIVE UPDATE 2026-11-10T22:38:51.011247+00:00: API identity optimization cutover

All 25 reference parts, 80 days of raw/payload history, 71 event-history days,
all five current capture tables and all 9,081,192 final results were verified.
The original three checkpoints remain byte-for-byte unchanged. dataset-ready.json
is legitimate and present; standalone-ready.json is still absent. The baseline
change-feed copy/fingerprint is running; no API feed activation yet.

Original identity capture and worker are stopped. Public identity hosts use the
healthy own tunnel/edge and temporary CH_WRITE=0 JSONL buffer. Do not start a
second resolver or broadly reconcile Compose. New tested application image is
identity-pixel/app:1.1.0-feed4 (source35d69b1); backup image is
identity-pixel/backup:1.1.0-cutover1 (sourcee1c753f). Neither normal source runtime
service has been cut over yet. New operational backup was downloaded/checksummed;
raw backup completed. Full native database backup has not started/completed.

Current source main is ceb75d4. Migration verification fixes bound FINAL reads
per day and normalize the cross-version nullable-port hash without omitting any
field. Backup starts only after verified dataset, avoiding the old circular
standalone-ready dependency. Its three guards passed inside the actual image.

Next: finish verified feed bootstrap; test real API reader credentials, ordered
committed pagination and complete row parity; atomically preserve/exchange the
old host result table; start target capture and gracefully switch edge; stop the
buffer and record/replay its finite JSONL frontier before the resolver advances.
Preserve progress, pending bytes, source originals, outbox and all grants. Then
resume sole resolver and verify catch-up before the guarded API flag release.

The older notes below describe earlier observations. Runtime and current manifests
take precedence. Logs: migration/feed-activation-bootstrap.log and
migration/final-dataset-verification.log.

--- Older observations ---

# Agent handoff: standalone identity migration

> API PIPELINE RESUME — 2026-11-10T21:16:10.776857+00:00:
> No migration copy/attach processes were active on repeated checks. The API
> pipeline work is resuming the remaining additive attachment/history/capture
> verification under migration/api-identity-cutover.lock. Original capture and
> worker remain stopped; temporary JSONL buffering stays live. No source data
> deletion, readiness assertion or reader switch is implied. Earlier handoff
> edits are preserved in migration/api-pipeline-before/.


> LIVE MIGRATION UPDATE — 2026-11-10 18:53 UTC (supersedes dated inventory below):
> Both DNS records now use the identity Cloudflare Tunnel. Edge currently proxies
> `identity-pixel-capture-buffer`, running app `1.1.0-rc1` with `CH_WRITE=0`:
> HTTP requests continue to append to shared project JSONL. The original worker
> is STOPPED; original capture is stopping with a 60-second grace period.
> A running stop job saves final checkpoints under `migration/quiesced-state/`.
> Final Compose now uses private networking, rc1 app/backup images, restricted
> backup mounts and a worker dataset-readiness guard. Do not start worker until
> reference/history/current capture/results are verified and `state/dataset-ready.json`
> is legitimately created. Graph and history transfers are still active; inspect
> process activity and logs before launching duplicates. Initial capture-copy
> attempt correctly refused while original capture was still stopping; rerun the
> `capture` migration action after both original containers are stopped.
> Source registry and tenants now checksum-match, including original versions.
> Public loader probes passed; 108 Node tests and isolated schema test passed.
> Own operational backup was downloaded and verified with restricted mounts.
> IP backup was independently rebuilt/redeployed without the identity mount;
> its four tests and fresh operational backup passed. Shared Caddy's two identity
> fallback routes now point to own edge port8874; other routes are unchanged.
> Still required: finish copies/checks, copy current capture and final result delta,
> reconcile reader endpoint, start final capture/worker, deploy backup daemon,
> verify live processing, remove temporary buffer, and refresh all final docs.


Last verified: **2026-11-10 18:40 UTC**. This is a dated observation, not a live
status page. Recheck the commands and manifests below when resuming.

**Cutover is unfinished. Do not run a blanket `docker compose up`.**
`state/standalone-ready.json` was absent at verification. Existing production
capture and worker are healthy against the old databases. Private env files
already point to the new database; recreating containers would change behavior.

Read [DEPLOYMENT.txt](../DEPLOYMENT.txt), [AGENTS.md](../AGENTS.md), then this file.
[STANDALONE.md](STANDALONE.md) describes the intended final deployment/recovery.
The user requested complete Compose separation, local ClickHouse, a new B2 bucket,
and documentation. They also asked why Cloudflare was needed: the new tunnel is
optional, and no public DNS switch has been performed.

## December 26 — Smaller database backups and local cleanup are live

Backup `1.2.10-fast` runs a weekly full plus dailies based on it, without the static people tables. Full `20261225T203015Z` was downloaded from B2 and restored in isolation: all 60 tables returned. This closes the outstanding full remote restore check for the current backup scope. Local snapshots are now removed automatically once verified on B2. Never delete B2 `identity/database/20261111T001425Z`; it is the only off-server copy of the people tables. See `docs/BACKUP_SCOPE.md` and the end of `DEPLOYMENT.txt`.

## Images

| Services | Image | Build/source |
|---|---|---|
| capture, worker | `identity-pixel/app:1.0.0` | Local [Dockerfile](../Dockerfile); Node 22.22.0 Alpine 3.22, pinned base digest |
| backup | `identity-pixel/backup:1.0.0` | Local [Dockerfile.backup](../Dockerfile.backup); Python 3.12 Alpine, pinned base digest; b2sdk 2.10.2 |
| clickhouse, db-init | `clickhouse/clickhouse-server:26.1.2.11-alpine` | Official image, digest pinned in Compose |
| edge | `caddy:2-alpine` | Official image, digest pinned in Compose |
| tunnel | `cloudflare/cloudflared:2026.10.7` | Official image, digest pinned in Compose |

[compose.yaml](../compose.yaml) is the authority for full external image digests,
service commands, mounts, and limits. The installed local image IDs at verification:

```text
identity-pixel/app:1.0.0
sha256:962c3497321bcfe60012bd0a6e99babba2c1cea8b253254e59433b2df3d648d2
identity-pixel/backup:1.0.0
sha256:840e7d7d79f97a2ce662b274ab2fdeb3fc8dc8c7d5ba201bcba0a444010a562f
ClickHouse image reference digest
sha256:64e514bb46b4e43341f4ac615202e4a5e66694bc180930f43d507a55d75d4848
```

Our two images are built locally; no remote registry publication was performed.
The running app image predates standalone source changes. Build/version the final
app image and update both capture and worker together before cutover. Building a
new tag does not update running containers. Browser contract release 1.0.7 is a
separate version from app container 1.0.0; preserve browser behavior.

`.dockerignore` limits app build context to source/scripts/package/Dockerfile.
`Dockerfile.backup.dockerignore` restricts the backup build context. Secrets and
database files must never be copied into images. Run locally built services as
UID/GID 1000:1000, as configured; ensure restored bind mounts are writable by them.

## ClickHouse

| Property | Dedicated target |
|---|---|
| Compose/container | `clickhouse` / `identity-pixel-clickhouse` |
| Version | 26.1.2.11 Alpine; official image, not a custom build |
| Application HTTP | `http://clickhouse:8123` on the Compose private network |
| Native TCP | `clickhouse:9000` on the private network |
| Fixed private IP | `172.30.88.2` |
| Network | `identity-pixel_identity_private`, internal, `172.30.88.0/24` |
| Public exposure | No published database ports; host can reach the private bridge IP |
| Data | `data/clickhouse` -> `/var/lib/clickhouse` |
| Logs | `data/clickhouse-logs` -> `/var/log/clickhouse-server` |
| Configuration | `deploy/clickhouse-config.xml` |
| Private auth | `secrets/clickhouse-users.xml`, `secrets/admin-client.xml` |
| Limits | 72 GiB container RAM; 64 GiB server RAM; 8 CPUs; bounded background pools |
| Native backup directory | `data/clickhouse/backups` |
| Initialization | `deploy/bootstrap.sh`, invoked by one-shot `db-init` |

Safe administration, with no credential in arguments:

```sh
docker compose exec -T clickhouse clickhouse-client \
  --config-file /run/secrets/admin-client.xml --query 'SELECT version()'
```

Local database inventory and definitions:

| Database/object | Purpose | Definition |
|---|---|---|
| `pixel_identity` | Raw requests, organized rows, payloads, ingest status, correlation events | `deploy/schema.sql` |
| `pixel_identity.*_archive`, local history/union views | Imported identity history without remote source dependencies | `deploy/history.sql`, `deploy/views.sql` |
| `pixel.identity_results_v1` | Versioned resolved identity results | `deploy/identity-results-v1.sql` |
| `pixel` registry/tenant objects | Resolver source selection and tenant configuration | `deploy/identity-results-v1.sql` |
| `pixel.identity_consumer_health_v1` | Consumer failure monitoring | `deploy/consumer-health.sql` |
| `MERGED.company` | Company reference data | `deploy/reference-schema.sql` |
| `crack.cracked_final` | Verified cracked-email fallback | `deploy/reference-schema.sql`, `deploy/identity-cracked-source.sql` |
| `NETNEW.md5_to_sha256` | Hash bridge | `deploy/reference-schema.sql` |
| `default.elixir_profile_serving_normalized_hash_build_20260502` | Primary profile source | `deploy/reference-schema.sql` |
| `default.elixir_profile_serving_current` | View of the primary source | `deploy/reference-schema.sql` |
| `Production_Tables.elixir_flat` | Flat profile reference | `deploy/reference-schema.sql` |

Reference data totals roughly 1.3 TiB compressed, before history/results/backups.
Schema initialization does not populate it. Independent physical copies are being
made from frozen parts; these are not remote views or hardlinks into another
project. Source originals are preserved. Subsequent reference refreshes need an
explicit validated import; no automatic cross-project synchronization is planned.

The old capture server is `ip2company-clickhouse` (24.8), reachable on host 8124
or old private address 172.30.87.11:8123. The old host graph/results server is
26.1.2.11 on host 8123/9000. They still serve production. Do not restart, recreate,
or delete these shared servers, their tables/accounts, or `rktad-backend`.

## Credentials and storage

Never print credential contents or use full `docker inspect`/rendered Compose
output. Inspect only selected non-secret fields. Private files are Git-ignored.

| Private path | Role |
|---|---|
| `secrets/credentials.json` | Existing ingest/replay/source/resolver credentials, preserved |
| `secrets/standalone-admin.json` | Dedicated database administrator |
| `secrets/standalone-accounts.json` | Dedicated reader/backup credentials and disabled-default password |
| `secrets/capture.env`, `secrets/worker.env` | Already generated for the new internal database endpoint |
| `secrets/bootstrap.sql` | Generated scoped grants and credential hashes; do not print |
| `secrets/b2.env` | New bucket/prefix-scoped runtime B2 key |
| `secrets/b2-provision.env` | Management credential found on this VPS and retained at the user's request |
| `secrets/backup.env` | Dedicated ClickHouse backup account |
| `secrets/tunnel.token` | Identity tunnel authentication |
| `secrets/host-reader-bridge.xml` | Optional host consumer bridge credential/configuration |

`scripts/configure.py` generates private standalone configuration and preserves
existing credentials/browser settings; it does not deploy. `scripts/provision.py`
prepares scoped SQL and invokes the target `db-init`; it no longer provisions the
old databases. Admin auth is restricted to database-local loopback. Application
roles are limited to the identity private subnet/loopback and scoped tables.

`logs/` contains durable request JSONL, replay checkpoint and job logs. `state/`
contains resolver/backfill progress and health. `migration/` contains private
before-config snapshots, part manifests, fingerprints and migration diagnostics.
Do not delete or reset them to obtain a clean-looking status.

## What is complete, and what is still live elsewhere

- Dedicated ClickHouse, edge and tunnel containers are running and healthy.
  `db-init` succeeded. Capture/worker remain the old live deployment.
- The new edge at host `127.0.0.1:8874` proxies the existing capture. Public hosts
  still use the old shared Caddy route through `127.0.0.1:8875`. Tunnel remote
  ingress is prepared for the two identity hosts only; DNS is not switched.
- Graph copying is in progress. Twelve parts had been attached at verification;
  this is not all source data. Reference merges were stopped on the target to
  preserve part comparisons. Check each manifest before resuming merges.
- Historic event import completed its recorded daily windows; payload history
  is still importing, with raw archive copying remaining. Consult the manifest,
  not a log's latest "copying" line, for acknowledged completion.
- Initial result snapshots for September, October and November were fingerprint
  verified. Results newer than the stored cutoff still need a final delta copy.
- Current capture tables, source registry/tenant verification, final result delta,
  worker relocation and public traffic cutover remain unfinished.
- A host `pixel.identity_results_compose_compat` Distributed table points to the
  target for testing. The original host `pixel.identity_results_v1` remains live
  and unchanged. No atomic reader cutover/archive rename has occurred.
- B2 bucket `leadpipe-identity-pixel-production` exists (private, SSE-B2 AES256),
  with a runtime key scoped to this bucket and the `identity/` prefix.
- Operational backup upload/download checksum verification succeeded. Seven raw
  JSONL snapshots were uploaded. A small native backup was uploaded, downloaded
  and restored with matching count/checksum. This is not a full production restore.
- The backup daemon is not deployed and `state/backup/database-success.json` is
  absent. The old IP project's operational backup still includes this folder.

## Resume safely

First inspect without reconciling services:

```sh
docker compose ps --format '{{.Service}} {{.Image}} {{.State}} {{.Health}}'
tail -n 5 migration/graph-copy.log migration/history-copy.log migration/results-copy.log
```

Existing long-running transfers may still be active. Check process activity before
starting a duplicate job. `scripts/migrate_standalone.py` supports `snapshot-graph`,
`attach-graph`, `history`, `results`, and `capture`. Part and history acknowledgements
are in `migration/graph-attached.json`, `migration/history-progress.json`, and
`migration/results-progress.json`. Errors are stored privately. Read the script
before use; it is migration tooling, not a daily scheduler.

Remaining work, in dependency order:

1. Finish copying and attaching all reference parts; validate source/target rows
   and part checksums. Finish identity-only raw/payload/event history and verify
   fingerprints. Preserve originals and snapshot evidence.
2. Finish final Compose topology: remove worker host networking and capture's
   external network dependency; add appropriate database/init dependencies; build
   the final app image. Do not start it against incomplete references.
3. Prepare continuous HTTP capture while stopping old DB writers. One proposed
   approach is a temporary collector using `CH_WRITE=0` to append JSONL during
   database cutover; this has not been deployed. Preserve headers, geo behavior,
   browser assets and replay coverage. Final ingress choice must remain explicit.
4. Stop original capture/worker DB writers, transfer current capture tables and
   final result updates, verify registry/tenant data, and preserve checkpoints.
   The `capture` helper requires both original containers stopped; it detaches
   the target raw-event materialized view during import and reattaches afterward.
   It requires no target writer during the copy. On interruption verify that the
   materialized view is attached before allowing new writes.
5. Bring up final capture/worker against owned data, verify acknowledged results
   and replay/checkpoint continuity, then switch the external reader compatibility
   endpoint without deleting old physical results. Preserve existing consumer
   scan-limit/provider alerts and verify they remain observable across the bridge.
6. Restrict the backup service's broad project bind mount before daemon deployment:
   the current `./:/project:ro` mount makes the management env readable, although
   the script excludes it from archives and does not load it. Use explicit required
   mounts so management credentials and unrelated private files are unavailable.
7. Start the independent backup daemon, verify a full database backup and completion
   manifest. Preserve all incremental bases. Remove the old IP backup's live mount
   and identity archive dependency only once replacement coverage is established.
8. Validate public capture, both hosts, provider behavior, resolver/monitor health,
   reader compatibility and backup recovery. Record actual readiness and update
   README, DEPLOYMENT, this handoff and STANDALONE to reflect the deployed state.

The earlier test run passed 108 Node tests and the isolated ClickHouse schema test.
Rerun relevant checks for new code/config changes. No source data deletion, account
removal, checkpoint reset, DNS cutover, or full migration completion is implied by
these earlier tests. During rollback reconcile new JSONL/results before switching
writers back; never overwrite acknowledged progress with an older saved cursor.

### Verified email import on 2026-12-07

Both original potfiles from `exports/crack` were uploaded to the private project B2
bucket under `identity/imports/potfiles/<file-sha256>/<filename>` and downloaded
for byte verification. The live worker uses the existing registered binary indexes.
To repeat this import, run
`python3 scripts/import_email_potfiles.py exports/crack/{md5,sha256}.potfile`
from the project root in Bash. The importer verifies each supplied digest against
the original bytes before inserting deduplicated normalized email pairs. It reads
both indexes back and prints aggregate counts. Keep source files private.

Of 2,828 distinct eligible emails, 2,818 were newly indexed and 10 were already
present. Both normalized hash types resolved for every email in the live worker
lookup test. 264 MD5 rows failed the email-format filter. For 79 MD5 and 37 SHA-256
rows the original bytes and normalized email hash differently. Only the normalized
hashes for those emails enter the resolver indexes. No historical results replay
was started for this import.

### Unchanged-result republication fixed on 2026-12-08

From the first 1.2.3 daily cycle (Dec 6 03:18 UTC) to Dec 8 15:03 UTC, the daily
`--refresh-unmatched` sweep republished about 5.5M identical results per day. The
comparison counted `static_params.custom = {}` as a change because the stored JSON
column drops empty objects and null-valued keys. The worker now runs
`identity-pixel/app:1.2.4-feed-dedupe`: the 1.2.3 image with only
`src/identity-change-feed.mjs` replaced. After deployment, the historical sweep
publishes only real changes (verified: 515 of 69,003 candidates, all
not_found->success). The sweep keeps its scope, so it still performs about 5.5M
lookups per day; it no longer publishes them. Rows already in
`identity_changes_v1` and the commit frontier were deliberately left untouched;
the API consumer holds a position in that feed. Its bridge was about 14.5M behind
on Dec 8 and must drain on its own. Do not reset or rewrite to hide that lag.

Merging `identity_results_v1` is COMPLETE (15:32-15:47 UTC; 25.5M physical rows ->
12.78M for 12.77M results). It ran per partition with `OPTIMIZE ... PARTITION ID ... FINAL`. Each
partition's FINAL count, distinct IDs and (id, version, status) fingerprint are
compared before and after. Script and results: `migration/feed-dedupe-20261208/merge/`.
The rewritten parts make the next native incremental backup roughly the table size (~20 GiB).
The requested page/person lookups are live as two tables: see `docs/RESULT_LOOKUPS.md`
and the December 8 22:33 UTC entry in DEPLOYMENT.txt, which also lists the worker image
`1.2.6-publication-alert` and the consumer requests deliberately not carried out
(feed cleanup, forced-merge setting, throttling). The feed cleanup ran on 2026-12-09 00:45 UTC under the consumer's replacement rule:
14,118,665 publications about pre-Dec-6 visits were removed from `identity_changes_v1`
after being copied to `pixel.identity_changes_removed_20261209`. That holding table
keeps the delete reversible; whether and when to drop it is the owner's decision.
The feed is therefore no longer a complete publication history for Dec 6-8.
Open: the consumer must adopt the lookups.

### Potfile re-import on 2026-12-08 (22:16 UTC)

`exports/crack/{md5,sha256}.potfile` had grown since the first import (3,727 and
1,658 rows). The same importer was rerun: 3,703 distinct eligible emails, 2,829
already indexed, 874 newly inserted, and all 3,703 read back from both verified
lookup indexes. 264 MD5 rows failed the email-format filter. Both fallback sources
(`verified_email_md5_v1`, `verified_email_sha256_v1`) are enabled, so new traffic
uses them at once. At import time 9,464 stored results (1,246 hashes) for these
emails were still `not_found`; no manual replay was started, and the daily
refresh-unmatched sweep (next 03:17 UTC) re-resolves them. The updated files were
NOT re-uploaded to B2 in this step.

### Anonymous-HEM potfile import on 2026-12-09 (13:17-13:20 UTC)

`exports/anonymous-hems/{md5,sha256}.potfile` hold emails cracked from the exported
never-resolved HEMs (49,744 MD5 and 24,020 SHA-256 rows, no digest mismatch; 264 MD5
rows failed the email-format filter). The same importer was run: 51,729 distinct
eligible emails, 902 already indexed, 50,827 newly inserted, all 51,729 read back
from both verified lookup indexes. A read-only check just before the import found
73,504 hashes (286,894 stored results) for these emails still `not_found`.
No manual replay or second resolver was started. The running `daily:2026-12-09`
sweep was at the 2026-10-29 visit day at import time and began publishing the
conversions on its next page; visits before that day convert in the
`daily:2026-12-10` sweep. EXPECT the `identity_publication_surge` alert for about a
day: roughly 287,000 real `not_found` -> `success` publications (email-only). The
feed consumer was NOT notified beforehand by the importing agent; the owner knows.
Open: files not uploaded to B2; re-run the "Checking the effect" query after the
Dec 10 sweep completes to confirm the conversions.

### Second potfile import on 2026-12-09 (19:54-20:08 UTC)

Requested by the owner; same importer, two runs, both exit 0 with full read-back.
1. `exports/no-identity-hems-20261209/{md5,sha256}.potfile`: 32,610 distinct emails,
   471 already indexed, 32,139 inserted. Pre-import read-only check: 46,974 hashes
   (154,371 stored results) still `not_found`.
2. `exports/adhoc-2026-12-09/sha256.potfile` with an empty MD5 file: 184,991 distinct
   emails, 139,646 already indexed, 45,345 inserted. Pre-import check: 14,603 hashes
   (68,575 results) still `not_found`; the two matched sets may overlap.
At 20:08 UTC the `daily:2026-12-09` sweep was already at the Dec 6 visit day, so
nearly all of these convert in `daily:2026-12-10` (03:17 UTC start). The publication
surge from the 13:17 import therefore continues for roughly another day. Same open
items as above: consumer not pre-notified by the agent, files not in B2, final
conversion counts unverified. `exports/no-identity-hems-20261209/{md5,sha256}.txt`
(snapshot 13:22 UTC) now includes hashes that have an email; use the `_uncracked` lists.

To add further hash-to-email pairs, follow `docs/ADDING_VERIFIED_EMAILS.md`.
Baseline on 2026-12-08 22:55 UTC: 520,279 of 3,227,987 unique HEMs never resolved.
