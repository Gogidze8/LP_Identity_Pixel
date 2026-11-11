# Identity bot protection

Deployed November 11, 2026. Policy: `declared-automation-20261111-v1`.
This is a conservative exclusion policy, not a measured 99.9% bot classifier.
User-Agent signatures are self-declared and spoofable; disguised automation can
pass. No country, shared IP, traffic-volume, or generic `bot` substring is used
by the new collector policy to decide that a visitor is a bot.

## Enforcement

Only `cdn.rktad.com` and `fortnum.leadpipe.com`, on `/sync/resolve`, `/id`, and
`/id/`, are affected. IP/company/form/partner hosts remain outside this collector.

Reviewed tokens: AmazonSelectionExplorerBot, OAI-SearchBot, OAI-AdsBot, GPTBot,
ChatGPT-User, YelpBot, LinkedInBot, FackleBot, and HeadlessChrome. ChatGPT-User
can represent a user-initiated automated fetch; it is deliberately excluded from
person identification. These tokens do not authenticate the operator's identity.

1. Cloudflare blocks the added crawler tokens before origin. Existing verified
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
Blocking itself is continuous. It checks 18 blocked origin probes and two normal
browser controls, then reads the previous hour's source requests for up to 50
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
