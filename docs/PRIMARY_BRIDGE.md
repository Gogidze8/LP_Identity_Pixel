# Primary identity bridge

This is an optional, independent source for the existing API reader. The original provider, form and return feeds keep their existing IDs, clocks and evidence. The new tables use the same host, credentials, column names and `rktad` source. The current row is one decision per pixel and page. Several pages can describe the same browser and person. Apply normal session and lead deduplication.

## Per-pixel form matching

The Pixel worker enforces [`use_form_identity`](FORM_IDENTITY.md#per-pixel-form-setting) before publishing. The default is **on** for every existing and new Pixel ID. All domains sharing that ID share the setting.

| Setting at page load | How the worker selects a person |
| --- | --- |
| On | A qualifying form or remembered identity can take priority over providers. |
| Off | The worker skips steps 1 and 2 below. Provider agreement and ranking still apply. A form alone cannot identify the visitor. |

Switching off leaves earlier visits intact. Switching back on starts a new period and requires a fresh qualifying form to remember a person. Delayed revisions follow the original visit time. The API should continue to read the selected primary row for each covered page. Applying today's switch to older rows or restoring a cached form match can change the intended result.

The switch is managed on the Pixel host. A dashboard control would need a separate authenticated connection to the Pixel settings. The read-only bridge does not accept settings changes.

## API switch

Use a separate reader mode. Keep the existing feed running until validation completes. The remote reader needs these substitutions throughout feed, hydration, membership and repair queries.

| Current table in pixel | Primary table in pixel |
| --- | --- |
| identity_changes_v1 | identity_primary_changes_v1 |
| identity_change_commits_v1 | identity_primary_change_commits_v1 |
| identity_results_v1 | identity_primary_results_v1 |
| identity_results_by_person_v1 | identity_primary_results_by_person_v1 |
| identity_results_by_page_v1 | identity_primary_results_by_page_v1 |

For the existing `buildRktadPagesSql`, use the new page index for the inner candidates query. Keep the outer current-results query under `FINAL`. Person lookups also need a current-row check because a later revision can change a person's membership.

1. Give primary mode its own cursor, inbox, receipts and repair checkpoint. Primary IDs are stable SHA-256 digests of the primary namespace, pixel and page. They differ from the original per-hash result IDs. Never reuse the raw cursor. Begin with no cursor. An empty initial committed ID means no data yet.
2. Keep the existing change-feed mode, cap, keyset pagination and idempotent writes. Store one latest revision per source result ID and ignore stale retries. The time bound and the full cursor pair both matter. Read full rows directly from the feed. A current row ahead of the cap is pending. Retry after the next commit.
3. Apply a success as one ordinary identified lead, including an email without a profile ID. A later `not_found` withdraws this page's primary selection. Recompute just the affected session and retain evidence, history, access rules, consent, exclusions, suppression, billing deduplication and verified direct identities. Never substitute a raw candidate for a held page. Retain the supplied exact email when enriching a profile. No special tier or extra charge.
4. Bind to the exact authorized pixel and page event. Keep the session refresh and full rebuild consistent. A person change on a shared browser affects later eligible events only. An actor-wide link can overwrite older sessions.
5. Compare in read-only mode first. Pick a settled cutover boundary for each installation. Reconcile any overlapping old links before enabling writes. Use only one writer for each page. Never union this stream with raw or form candidates as additional leads. Earlier data remains in the legacy path. Reverting the reader requires reconciling affected sessions and restoring the corresponding independent cursor.

### Committed cap

~~~sql
SELECT committed_emitted_at, committed_source_result_id
FROM pixel.identity_primary_change_commits_v1 FINAL
WHERE source = 'rktad'
~~~

### Page of complete revisions

For the first read use the Unix epoch and empty ID for the lower bound. Keep microseconds and compare versions as unsigned integers.

~~~sql
SELECT source, source_result_id, source_pixel_id, pppid, status, canonical_sha256,
       profile_pid_all, observed_at, loader_observed_at, confidence,
       toJSONString(payload) AS payload_json, emitted_at, toString(result_version) AS result_version
FROM pixel.identity_primary_changes_v1 FINAL
PREWHERE source='rktad'
  AND emitted_at >= toDateTime64({after_at:String},6,'UTC')
  AND emitted_at <= toDateTime64({cap_at:String},6,'UTC')
  AND (emitted_at,source_result_id) > (toDateTime64({after_at:String},6,'UTC'),{after_id:String})
  AND (emitted_at,source_result_id) <= (toDateTime64({cap_at:String},6,'UTC'),{cap_id:String})
ORDER BY source,emitted_at,source_result_id LIMIT 500
~~~

## Selection and measurement

The five-minute worker publishes an initial decision once the acknowledged provider replay, form export and return scan cover the event. Actual availability also depends on processing time, storage and reader polling. A result can change after initial publication. Replace the previous revision under the same ID even when a newer success contains a different email. Recompute the affected lead without a second charge. An early result carries no promise of finality.

1. Prefer a valid form on this page. A unique submitted address takes priority over an unambiguous complete typed address. Reuse an exact provider match. When providers disagree with the form, use the exact form address and only independently verified profile data.
2. Apply authorized form memory on later visits to the same pixel, normalized host and stable browser. A new qualifying form can change the person. The API's verified direct identity remains protected.
3. Accept a single valid provider email. On competing pages, count one vote per independent leg. Duplicate hashes and retries add no votes. A leg supplying multiple different emails abstains. Two providers agreeing on one canonical email win, including TD and FXF against LI. Otherwise choose the first usable vote in LI, TD, FXF order. A fully verified shared profile can collapse aliases, with the same vote order for its representative address. Keep only the selected candidate's payload.
4. Estimates apply per page. Different pages on a browser without a qualifying form may select different people. Never propagate a provider guess as form memory, combine profiles by name or fill an empty page from a previous guess. Unbound conflicts, incomplete evidence, ambiguous votes, conflicting profile IDs on the chosen email and missing addresses can still yield no selection.

The ranking is a coverage choice. In the 2026-12-14 17:10:26 to 2026-12-22 11:15 UTC comparison, 817 pages had competing addresses, a usable submitted form and one unambiguous address per participating leg after deduplication by pixel and submitted address. LI matched 227/690, TD 174/725 and FXF 23/478. The agreement rule matched 96/164, the fallback matched 161/653 and 489 submissions had no exact provider match. These rates measure address equality on that sample. They cannot establish personal identity. Ranked and agreement selections carry null confidence. The private scores store selection reasons and votes. Repetition is diagnostic only. Run `scripts/primary-accuracy.sql` for comparisons with later submitted addresses. It uses a different, forward-looking sample.

## Source operations and recovery

1. After the existing provider, lookup, form and return schemas, apply `deploy/identity-primary.sql` and `deploy/identity-primary-reader.sql` on dedicated ClickHouse. Apply `deploy/host-identity-primary-compat.sql` on the inbound host only. The reader receives five SELECT grants. Keep the candidate cache, scope bindings, history, scores and progress private.
2. Update the backup guard before enabling the scheduled worker. It checks the primary outbox, busy flag, progress and three publication clocks before and after the native snapshot. The database backup includes all tables under pixel. Restore one consistent snapshot. Never mix a newer operational outbox with an older restored database. Verify source caps, scope history, pending keys and indexes before resuming the sole publisher.
3. The worker runs after successful forms and returns if sufficient cycle time remains. Preserve the fixed loader start `2026-12-22T09:50:00Z`. The loader cutoff excludes older pages even when revised later. The three input cursors and deferred keys live in `pixel.identity_primary_progress_v1`. A bounded batch updates the private cache and only affected scopes. It rechecks current results before publishing changes. Outbox retries retain the original revision. Progress removes work only after acknowledgment. Avoid changing the start, running a second resolver or resetting a cursor.
4. Inspect `state/primary-health.json`, `state/scheduler.json`, `state/monitor.json` and aggregate `logs/identity-primary.log`. Compare the maximum primary result and change versions with the committed version. Check `ready` for work already eligible, `waiting` for pages beyond initial coverage, and `awaiting_review` for provisional pages. The latter stay queued until `covered_ms` passes their event time. `preview_ms` is the latest early scan boundary. Input revisions trigger immediate reconsideration on the next eligible pass. The original held conflicts are reconsidered in batches of 200 using the same primary IDs. Repeated failed or stale cycles, inconsistent clocks or a backlog behind coverage need investigation. A crash with a busy progress row protects snapshots until the scheduled retry completes.
5. To pause, disable `IDENTITY_PRIMARY_START` on the idle worker after checking the outbox and pending state. Preserve the primary tables, progress, backup guard and original feeds. Do not remove published records or roll back shared services. To resume, restore the same start. Run `node --test test/*.test.mjs`, `python3 -B -m unittest discover -s test` and `python3 -B scripts/test_form_identity.py` from a clean checkout before deploying changes.
