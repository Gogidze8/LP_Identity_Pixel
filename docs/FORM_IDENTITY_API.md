# API handoff for form-based identification

For pages covered by the [primary bridge](PRIMARY_BRIDGE.md), use the Pixel's selected row alone. The instructions below describe the separate form and return feeds for the legacy reader. Their coverage starts at 2026-12-14 17:10:26 UTC. Historical visits can appear with a much later publication time. Start both feeds at their initial cursors and use the authoritative event for the visit time.

The [per-pixel setting](FORM_IDENTITY.md#per-pixel-form-setting) defaults to on. When explicitly off, the worker excludes typed and submitted addresses from identification and skips remembered form assignments for those visits. IP2Company still collects forms. The API should never fill a missing identity from its own cache of earlier form matches. Existing links remain in place, and re-enabling requires a new qualifying form to establish memory.

## What visitors should see

Show one ordinary **identified lead** when a qualifying form identifies a visitor. Keep the existing lead, access, credit, deduplication, suppression and consent rules. The internal source and submission flag must never create a new public label, lead category or billing tier. A captured email is neither proof of email ownership nor permission to send messages.

Use the same policy for an email captured on blur or change as for one submitted. The source chooses one unique submitted address first. Without a submission it can choose one unique complete typed address. Repeated copies count once. Ambiguous addresses at the winning priority produce no override.

| Incoming action | Required behavior for that visit |
| --- | --- |
| `prefer` | Select the existing provider candidate whose canonical email hash matches. Keep the other candidates internally. Do not create a second lead. |
| `identify` | Use the supplied email as an ordinary identified lead. A boolean `payload.form_override = true` explicitly allows the form to win over conflicting provider emails. Without that flag this remains the no-provider fallback. |
| `assign` | Use the saved form person on this return page, even if a provider disagrees. Validate `payload.email` and its canonical hash. |
| `clear` | Withdraw only this stream's decision for this page. Recompute from the other current evidence and retain the withdrawn revision. |

An existing direct, verified identification remains authoritative. Never attach a form based on IP, cookie, host, similar name, graph PID, or email alias alone. A validated first form may override one or more different provider emails, including on a browser with no earlier form. A single exact provider match already identifies the visitor and also establishes browser memory.

## Read the original form feed

Each stream has a change table and a commit table. The API does not need access to raw forms, either project's journals, the graph, or any new credentials. Use the existing inbound identity reader path. Query the form feed separately so a form-only visit is processed even when it has no provider rows.

First read a fixed upper bound. An empty feed has a zero timestamp and empty ID. Missing or invalid rows here are errors, never permission to skip ahead.

```sql
SELECT toString(committed_emitted_at) AS cap_at,
       committed_source_result_id AS cap_id
FROM pixel.identity_form_change_commits_v1 FINAL
WHERE source = 'ip_form'
```

Read in ascending order to the fixed upper bound. Start the new cursor at `1970-01-01 00:00:00.000000` UTC and the empty string. Preserve all six fractional digits in the cursor.

```sql
SELECT source, source_result_id, source_pixel_id, pppid, action, submitted,
       preferred_source_result_id, canonical_sha256, profile_pid_all,
       toString(observed_at) AS observed_utc,
       toString(loader_observed_at) AS loader_utc,
       toJSONString(payload) AS payload_json,
       toString(emitted_at) AS emitted_utc,
       toString(result_version) AS revision
FROM pixel.identity_form_changes_v1 FINAL
WHERE source = 'ip_form'
  AND emitted_at >= toDateTime64({after_at:String}, 6, 'UTC')
  AND emitted_at <= toDateTime64({cap_at:String}, 6, 'UTC')
  AND (emitted_at, source_result_id) >
      (toDateTime64({after_at:String}, 6, 'UTC'), {after_id:String})
  AND (emitted_at, source_result_id) <=
      (toDateTime64({cap_at:String}, 6, 'UTC'), {cap_id:String})
ORDER BY source, emitted_at, source_result_id
LIMIT 500
```

- Store the latest action per `(source, source_result_id)`. The source result ID stays fixed for a page across new data, corrections, and withdrawals. It is separate from `preferred_source_result_id`, which refers to an existing `rktad` provider result.
- Treat `result_version` as a UInt64. Compare it using exact integer arithmetic. Repeated or older revisions have no side effects. Keep the revision for a clear so a delayed retry cannot reactivate it.
- Advance the form cursor only after the change, any durable pending work, and the affected session updates have been acknowledged. Keep provider cursors and clocks separate. If the read fails or stops short of the cap, retry from the last acknowledged pair.
- The source normally waits for a 30-minute page window plus replay and scheduling time. Old provider and session decisions may already exist when a form change arrives. A later source revision can add a verified profile to an email-only lead.

## Read the return-visit feed

The source checks the same pixel, normalized host and persistent browser ID. A form-only identification, a direct override or an exact provider confirmation can establish a remembered identity. A later provider suggestion cannot change it. A different unambiguous valid form changes the assignment on its page and later qualifying pages. The original form time determines order. Earlier visits keep their original person. A repeated form with the same address does not create another lead. Missing, blocked or conflicting browser evidence cannot authorize a return assignment.

This feed emits explicit page decisions. Both feeds use the same paging, revision and retry rules with separate durable cursors. The referring form ID is for audit. Its original page may have one agreeing provider and therefore no separate form change. Never require that change to exist. An assignment includes its own minimal email so it can be processed independently. A later correction can also withdraw an old assignment.

| Field | How to use it |
| --- | --- |
| `source_pixel_id`, `pppid`, `loader_utc` | Identify the target page, check the event time and resolve its authorized session. |
| `observed_utc` | In `ip_form` this is the form observation. In `ip_form_return` it is the target page's first validated identity post. |
| `anchor_source_result_id`, `anchor_utc`, `submitted` | Describe the originating form for an assignment. A form that changes the person on its own page can be observed after that page loaded. |
| `emitted_utc`, `source_result_id`, `revision` | Order delivery and reject stale retries within each feed. Use actual evidence time to order form changes across feeds. |

For example, suppose a browser submits email A on Monday. Tuesday's visit has a provider suggesting B and no form. Use A on Tuesday. A valid form with email C on Wednesday switches the person to C from that page forward. Monday and Tuesday keep A. Start a separate history for a new browser ID or site. Do not copy any assignment onto a page that lacks its own evidence.

```sql
SELECT toString(committed_emitted_at) AS cap_at,
       committed_source_result_id AS cap_id
FROM pixel.identity_form_return_change_commits_v1 FINAL
WHERE source = 'ip_form_return'
```

```sql
SELECT source, source_result_id, source_pixel_id, pppid, action, submitted,
       anchor_source_result_id, toString(anchor_observed_at) AS anchor_utc, canonical_sha256,
       toString(observed_at) AS observed_utc,
       toString(loader_observed_at) AS loader_utc,
       toJSONString(payload) AS payload_json,
       toString(emitted_at) AS emitted_utc,
       toString(result_version) AS revision
FROM pixel.identity_form_return_changes_v1 FINAL
WHERE source = 'ip_form_return'
  AND emitted_at >= toDateTime64({after_at:String}, 6, 'UTC')
  AND emitted_at <= toDateTime64({cap_at:String}, 6, 'UTC')
  AND (emitted_at, source_result_id) >
      (toDateTime64({after_at:String}, 6, 'UTC'), {after_id:String})
  AND (emitted_at, source_result_id) <=
      (toDateTime64({cap_at:String}, 6, 'UTC'), {cap_id:String})
ORDER BY source, emitted_at, source_result_id
LIMIT 500
```

## Apply a change from either feed or a regular provider

1. Resolve the current authorized tenant and site from `source_pixel_id`. Bind `pppid` to exactly one current authoritative page event and its `matched_event_key`. Reject cross-tenant conflicts and disallowed traffic. Keep missing or late events pending under the existing reconciliation policy.
2. Load all current provider results for that exact pixel and page using the existing page lookup and `identity_results_v1 FINAL`. Revalidate on both a form change and a regular provider change. Never interpret a failed, partial or pending lookup as zero identities.
3. Group successful candidates by canonical email hash using `classifyEmailIdentityPage`. For `prefer`, the chosen provider result must still belong to this page, be successful, and match the supplied canonical hash. When several hashes refer to one email, show one candidate. A stale preference must never suppress unrelated valid results.
4. For `identify`, require a complete provider lookup with no pending results or errors. Validate that the trimmed, lowercased `payload.email` hashes to `canonical_sha256`. Apply the usual access, suppression, consent, deduplication and credit checks.
   - If `payload.form_override` is the boolean `true`, use the exact form address even when successful provider emails differ. Reuse a lead by the authorized canonical address. If the source supplied a profile ID, only use enrichment verified for that form address and matching a current successful profile on this page. Otherwise keep the form lead email-only. Never copy a different candidate's details. Treat the flag as internal metadata.
   - Without that flag, require zero successes. A later success invalidates the old fallback. Reconcile again when the new form revision arrives.
   - A direct page decision supersedes a stale return assignment on that page. Recompute on either feed's `clear` using the latest revision of the other feed. Keep one lead even if the return withdrawal arrives later.
5. For a return assignment, validate the normalized email and SHA-256, reuse the normal authorized lead and enforce suppression and credit rules. A conflicting provider alone cannot override that assignment. Preserve verified direct identities. A newer valid form on the current page takes precedence over an older return decision while corrections are arriving.
6. Apply each result only to the session containing its authorized event. Use the latest applicable form person for a session, retaining the event history. On a correction, withdrawal, routing change or reassignment, recompute both the old and new session. Keep all other sessions intact. Never propagate the newest email to every past session on an actor or backfill earlier visits in the absence of an assignment.

## Integration points and acceptance cases

The current bridge in `src/domain/external-identity-bridge/runner.ts` needs both form streams and must reevaluate when any input changes. The session SQL in `src/ch/jobs/analytics-sessions-v2-sql.ts` aggregates external links by actor. Scope form decisions to the actual event in both full session reconstruction and `refreshSessionIdentitiesSql`. Adding an ordinary actor-wide link alone could apply a form to other visits.

Test a first override of one or more successful providers, an independently verified shared profile, an email-only override, a switch followed by a return withdrawal, an exact winner among LI, FXF and TD, a typed-only lead, a corrected submission, a mismatching provider, multiple conflicting typed or submitted addresses, graph enrichment, a provider arriving after the form, repeated feed pages and a clear followed by a stale retry. Include a verified direct identity, a provider disagreement on return, a person change on a shared browser, two sessions on one cookie, cross-tenant page collisions and existing credit/suppression checks. Verify that duplicate deliveries do not create an additional lead or additional charge and that refresh and full rebuild agree.

During rollout, compare both consumer cursors with their respective committed caps. Count pending, applied, withdrawn, excluded and retried pages, plus affected distinct sessions and leads after deduplication. Never use feed row counts as a billable lead count. Keep contact details, hashes, browser IDs and raw payloads out of operational logs.
