> Historical deployment notes. Current operations: [standalone architecture and recovery](STANDALONE.md) and [DEPLOYMENT.txt](../DEPLOYMENT.txt). Older cron, image, database, and cross-project references below are not current instructions.

# fortnum.leadpipe.com identity pixel alias

**VERSION: v1** · 2026-09-17
CHANGELOG:
- v1: add and verify the Leadpipe identity alias without removing cdn.rktad.com

## Installation and behaviour

Change only the hostname in an existing identity embed:

```html
<script async src="https://fortnum.leadpipe.com/sync/resolve?i=YOUR_EXISTING_PIXEL_UUID&u=YOUR_EXISTING_BASE64URL_JSON"></script>
```

The existing `https://cdn.rktad.com/sync/resolve` endpoint remains active. Both
hostnames use the same listener, identity script, three providers, browser IDs,
parameter validation and country allowlist. Legacy no-parameter embeds also
remain supported. `i` is the existing pixel UUID; `u` is the existing opaque
base64url JSON used for pppid/custom metadata. Do not substitute the IP/form
pixel's base64url-in-i convention. Use one identity embed per intended install;
loading both aliases can produce duplicate provider runs.

The unchanged script reads `document.currentScript.src` and sends results to
`/id` on its own origin: a fortnum embed posts to `https://fortnum.leadpipe.com/id`.
It does not enable IP/form capture. No listener rebuild or application release
bump was needed; the running pixel remains release 1.0.6.

## Capture and enrichment

Requests enter existing JSONL, raw_requests, organized and payloads. Migration
009 modifies only `datasdk.rktad_sync_hit_events_from_raw`'s SELECT, retaining
its target table and avoiding a drop/recreate capture gap. The host filter now
accepts exactly `cdn.rktad.com` and `fortnum.leadpipe.com` for GET /sync/resolve
and POST /id (including /id/). Company/assets/internal IP/form traffic stays
excluded. Source request hosts remain verbatim in raw capture.

Both identity aliases feed `datasdk.rktad_sync_hit_events`, `rktad_sync_hits`
and the existing host-side identity resolver into `pixel.identity_results_v1`.
There is no new identity database, resolver, queue or enrichment schedule.
Existing `(pixel_id, pppid)` correlation semantics are unchanged; hostname is
not a separate tenant or identity key.

The optional `--include-identity-history` company discovery path recognizes
both identity hosts. Default hourly company discovery still reads only assets
and company `/a.js`; internal.datasdk.ai remains excluded as before. No cron,
provider credentials/settings, company view, grants or Tailscale changes.

## DNS and TLS deployment

- Zone: `leadpipe.com`, ID `365ca1b94762e0f2c9eaf167743225a1`.
- New record: proxied A `fortnum.leadpipe.com` → `178.63.154.218`, TTL auto.
- Record ID: `0d1878504b49b459c3b1df004adb374d`.
- All 41 pre-existing Leadpipe DNS record objects compared equal before/after.
- Dedicated Origin CA RSA certificate, SAN only `fortnum.leadpipe.com`, expires
  2041-09-13. Key generated locally and never sent to Cloudflare.
- Certificate/key: `/projects/caddy/data/fortnum-leadpipe-tls/` (restricted).
- Caddy addition: `deploy/fortnum.leadpipe.com.caddy`, appended to the active
  `/projects/caddy/Caddyfile` without changing its existing contents.
- Same Cloudflare-only origin access rules, listener port 8876, no-store response,
  origin-attribution headers and HTTPS/security response headers as the CDN host.
- Dedicated Caddy access log `/data/fortnum-leadpipe-access.log`.

Apply the checked migration using `bash scripts/migrate.sh`. For replication,
issue a dedicated certificate, install its key securely, append the site block,
validate/reload Caddy, then publish only this DNS record. Private before/after
and verification evidence is under `backups/fortnum-pixel-20260917/`.

CSP can allow this hostname via an explicit host entry or an applicable
`https://*.leadpipe.com` source. Allowing company.leadpipe.com alone or `'self'`
on a different origin does not allow it automatically. Loader script and collector
connections need applicable script-src/connect-src permission, and external
provider resources still require their own applicable permissions. This alias
does not proxy provider traffic or bypass CSP.

## Verification

- All 102 Node tests passed. Alias tests cover preserved i/u, same-host posts,
  run/browser IDs, no form hooks, invalid parameters and geo gating.
- `python3 scripts/test_fortnum_identity.py` passed in an isolated ClickHouse
  container: migration from the old MV, old/new loader and hash events, rejection
  of IP/form and lookalike hostnames, and preservation of data on rerun.
- Public HTTPS loader GET and telemetry POST succeeded on both aliases. All four
  request IDs appeared in raw_requests and rktad_sync_hit_events, with identical
  successful pixel UUID / pppid decoding. Synthetic telemetry had no email hashes
  and did not create fake person resolutions.
- Public tests from this server received geo-disabled JavaScript on both aliases.
  Local requests to the deployed listener with US country metadata returned
  byte-identical active scripts; DE requests remained geo-disabled. Live identity
  match rates and all third-party provider responses were not measured by this test.
- Public DNS resolved the new hostname after initial propagation. Caddy validated
  and reloaded successfully. All original capture object definitions were unchanged
  except the intended sync MV; crontab compared byte-for-byte unchanged.

## Disable / rollback

To disable just this alias, remove only its DNS record and Caddy site block,
then validate/reload Caddy. Keep the original CDN host and all captured data.
The additive MV filter may safely remain for catch-up replay. Do not edit or
remove an applied migration; a database rollback would require a new migration
and consideration of fortnum events still awaiting replay.
