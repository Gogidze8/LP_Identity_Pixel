# Primary identity bridge

This is an optional, independent source for the existing API reader. The original provider, form and return feeds keep their existing IDs, clocks and evidence. The new tables use the same host, credentials, column names and `rktad` source. The current row is one decision per pixel and page. Several pages can describe the same browser and person. Apply normal session and lead deduplication.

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

The scheduled worker waits until the return worker covers the event. The existing replay, export and form settling delays still apply. An indexed feed read can be fast while the newest events are still settling.

- A valid form on this page wins. Submitted addresses take precedence over complete unambiguous typed addresses. An exact provider match selects its existing verified data. A disagreeing form uses its exact email with a profile only when independently verified. An authorized return assignment covers a remembered form on the same pixel, normalized host and stable browser. A changed form can switch the person. A direct, verified API identity remains protected.
- A provider-only page may select one unambiguous email. Several distinct emails collapse only with a validated browser visit, complete evidence and one shared valid profile ID on every successful result. A deterministic representative keeps its own payload. Names, similar strings and employer matches never merge people.
- In the same verified browser scope, a later provider-only page with a different person stays on hold. The earlier unambiguous person is a consistency check. They are never copied to pages lacking evidence. A subsequent form may change the choice. Simultaneous incompatible provider choices stay on hold. A correction can retract or release later choices. Missing persistent browser proof precludes cross-page carryover.
- Agreement and repetition never select a winner. Each of LI, FXF and TD gets at most one vote. A conflicted leg abstains. Repetition requires a unique leader seen on at least two strictly earlier pages. The private score table records same-page evidence and predictions from a previous competing page within 24 hours for comparison with a subsequent submission. Intervening direct decisions or returns end the comparison. The report in `scripts/primary-accuracy.sql` groups by installation and predictor, counting the first comparison per submitted email in 30 days. It reports exact email match, including misses when no candidate matched. Corrections can revise historical comparisons. This is diagnostic evidence. No model is self-promoted. Require independent forward validation before considering the proposed 95% threshold.

## Source operations and recovery

1. After the existing provider, lookup, form and return schemas, apply `deploy/identity-primary.sql` and `deploy/identity-primary-reader.sql` on dedicated ClickHouse. Apply `deploy/host-identity-primary-compat.sql` on the inbound host only. The reader receives five SELECT grants. Keep the candidate cache, scope bindings, history, scores and progress private.
2. Update the backup guard before enabling the scheduled worker. It checks the primary outbox, busy flag, progress and three publication clocks before and after the native snapshot. The database backup includes all tables under pixel. Restore one consistent snapshot. Never mix a newer operational outbox with an older restored database. Verify source caps, scope history, pending keys and indexes before resuming the sole publisher.
3. The worker runs after successful forms and returns if sufficient cycle time remains. Preserve the fixed loader start `2026-12-22T09:50:00Z`. The loader cutoff excludes older pages even when revised later. The three input cursors and deferred keys live in `pixel.identity_primary_progress_v1`. A bounded batch updates the private cache and only affected scopes. It rechecks current results before publishing changes. Outbox retries retain the original revision. Progress removes work only after acknowledgment. Avoid changing the start, running a second resolver or resetting a cursor.
4. Inspect `state/primary-health.json`, `state/scheduler.json`, `state/monitor.json` and aggregate `logs/identity-primary.log`. Compare the maximum primary result and change versions with the committed version. Check ready and waiting counts separately. Waiting pages are awaiting return coverage. Repeated failed or stale cycles, inconsistent clocks or a backlog behind coverage need investigation. A crash with a busy progress row protects snapshots until the scheduled retry completes.
5. To pause, disable `IDENTITY_PRIMARY_START` on the idle worker after checking the outbox and pending state. Preserve the primary tables, progress, backup guard and original feeds. Do not remove published records or roll back shared services. To resume, restore the same start. Run `node --test test/*.test.mjs`, `python3 -B -m unittest discover -s test` and `python3 -B scripts/test_form_identity.py` from a clean checkout before deploying changes.
