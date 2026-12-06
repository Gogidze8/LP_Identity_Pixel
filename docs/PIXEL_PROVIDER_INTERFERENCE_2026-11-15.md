# Provider failures and competing tags — November 15, 2026

Investigation only. Production browser assets, provider settings, consent behavior,
capture/worker images, checkpoints and deployment configuration were not changed.
Private SQL, vendor snapshots and browser reproductions are in
`migration/pixel-interference-20261115/` (ignored by Git).

## Findings

**A shared LiveIntent configuration can interfere with our pixel. It is a
reproduced failure mechanism, not a proven explanation for all current errors.**

The actual `https://b-code.liadm.com/lc2.js` downloaded at
2026-11-15 18:47 UTC has SHA-256
`af0a59971ef990bc5547c96fbe63a04785033934f40a5c7b2ed06b816644f572`.
Its standard client accepts the first configuration. Later `liQ.push({config})`
calls do not replace that configuration. A pre-existing `window.LI` configuration
also takes precedence when the client initializes. Our pixel pushes publisher
72731 and calls the shared `window.liQ.resolve`, so a previously configured
standard client can direct our call to another publisher.

Real Chromium tests using that downloaded library confirmed:

| Scenario | Publisher used by our LI call | Outcome under controlled responses |
| --- | --- | --- |
| Ours alone | 72731 | Success |
| Another standard client queued first | 99999 | Resolve error |
| Another standard client loaded first | 99999 | Resolve error |
| Existing legacy `window.LI` configuration | 99999 | Resolve error |
| Ours first, other standard configuration later | 72731 | Success |

Provider responses were mocked: publisher 72731 received a synthetic identifier;
99999 deliberately received HTTP 403. This establishes configuration selection
and failure propagation, not that a real competing publisher necessarily returns
403. No synthetic identifiers or test events reached production collectors.

**A second identity tag does not automatically cause this conflict.** The public
lindas.com page also loads a Webhawk/Contanuity tag using
`window.liQd_did_004v` and `d-code.liadm.com/did-004v.min.js`. That is a separate
client namespace. Both loading orders passed with the actual distributor library.
A live headless diagnostic on lindas.com retained our publisher 72731: our LI
request and the distributor request each returned HTTP 204; FXF and TD completed
with empty results. Those were successful no-match responses. Our identity
script was served locally to the diagnostic browser, and collector posts were
intercepted; this was not an unmodified customer-browser measurement.

**Timeouts also discard otherwise valid late results.** A controlled 6.5-second
FXF/TD response was aborted by our six-second deadline and produced no identity
post. LI has an eight-second outer deadline. Increasing deadlines may recover
some results, but these tests do not estimate production recovery or establish
that longer waits solve provider failures.

**Current LI telemetry combines different causes.** A rejected provider request
and a provider consent restriction both became `detail=resolve` in the browser
tests. Synchronous resolver exceptions also use this label. Current production
records cannot distinguish these cases or establish the active publisher.

## Production evidence

Fixed cohort: November 14 18:00 through November 15 18:00 UTC, 120-second outcome
grace, distinct installation/run/provider with a received start. Reviewed bot
signatures were excluded; that does not guarantee all remaining traffic is human.

- LI: 150,791 errors / 300,000 starts. Of those errors, 79,271 were `resolve`,
  51,652 `timeout`, and 19,868 `script`.
- Chrome-labelled LI `resolve` errors: 78,830; elapsed-time p10 / median / p90
  was 34 / 50 / 200 ms. These failures generally precede the eight-second outer
  deadline, so increasing network priority alone does not explain or fix them.
- FXF had 42,899 timeout reports; TD had 45,700. Their Chrome-labelled timeout
  medians were 6,001 ms; LI's was 8,001 ms, matching our configured deadlines.
- LI errors varied considerably by site: saffordhyundai.com 26,386 / 27,497
  starts (96.0%); bmwofowingsmills.com 22,597 / 24,753 (91.3%);
  saffordofwinchester.com 203 / 7,556 (2.7%). See saved SQL for exact host names.
  Site differences alone do not establish a causal configuration conflict.

The first two high-error sites returned Cloudflare HTTP 403 to both static and
headless checks from this VPS. Their live script configuration could not be
inspected. No challenge bypass was attempted. Successful inspection of
lindas.com does not establish behavior on those sites.

## Prioritization and next changes

1. Start our loader early in the document head, asynchronously, after applicable
   consent requirements. Avoid unnecessary load/idle delays. The inspected
   lindas.com installation already places our loader in the head and starts the
   identity child script without a deliberate wait.
2. A targeted `fetchpriority="high"` hint can prioritize our loader and the
   identity child script. Chromium tests observed initial priority change from
   Low to High. This is not a guaranteed execution order or a measured production
   speedup; test page performance before general rollout. Do not boost every
   third-party request indiscriminately.
3. Fix shared-client conflicts through a provider-supported independent client
   or namespace. Do not reset `window.liQ`, replace another tag's configuration,
   or race for ownership. The observed distributor client demonstrates coexistence,
   but its distributor identity must not be substituted for our publisher identity.
   LiveIntent's public implementation guide advises against iframe installation.
4. First add bounded diagnostic fields while keeping the existing terminal
   status/detail contract: synchronous exception versus failure callback,
   allowlisted error/cause names, expected-versus-actual publisher state,
   script-load and resolve duration, timeout phase, and page visibility.
   Do not send raw SDK error messages, URLs, cookies, or identifiers in diagnostics.
   Use the resulting site-level evidence to choose a conflict fix, consent/site
   correction, or a measured timeout/retry experiment. Do not bypass consent.
5. Retain the separate delivery improvement from the reliability review:
   acknowledged sends, stable event IDs, bounded retries, and deduplication.
   That addresses fetched identifiers failing to reach capture, not provider
   no-match responses or configuration failures.

## Validation and references

- Ten isolated browser scenarios passed, including the two real namespaced
  distributor loading orders, consent denial, blocked script and late response.
- Two Chromium priority-hint checks passed.
- Twelve existing pixel execution/hardening tests passed.
- Live diagnostic: one accessible site completed all three legs; two high-error
  sites were inaccessible. No production change or permanent monitoring was made.

Private entry points: `browser-interference.mjs`, `priority-test.mjs`,
`live-page-observation.mjs`, `site-outcomes.sql`, `error-timings.sql`.
Reproductions require the pinned downloaded SDK snapshots and local Playwright
dependency alongside those scripts; neither vendor code nor dependencies are
committed. Successful reproduction does not imply ongoing vendor compatibility.

References:

- [LiveIntent implementation guide](https://support.liveintent.com/liveconnect-implementation-guide/)
- [LiveIntent client source and initialization documentation](https://github.com/LiveIntent/live-connect)
- [MDN script fetch priority](https://developer.mozilla.org/en-US/docs/Web/API/HTMLScriptElement/fetchPriority)
- [Browser resource-priority guidance](https://web.dev/articles/fetch-priority)
