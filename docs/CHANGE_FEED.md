# Identity change feed: operation and recovery

Status: implemented behind an opt-in switch. Production activation is not yet
verified. The standalone migration remains separately owned; consult HANDOFF.md
and DEPLOYMENT.txt before operating the authoritative checkout.

## What changes

The existing `pixel.identity_results_v1` remains the latest result for each
`(source, source_result_id)`. Its ordering key and replacement semantics are
unchanged. New publications also enter `pixel.identity_changes_v1`, ordered by
`(source, emitted_at, source_result_id)`. Readers seek by that same key and cap
each page at `identity_change_commits_v1`. An explicit scalar time lower bound
is required as well as tuple pagination for ClickHouse to prune feed granules.

The resolver writes a private fsynced batch to
`state/change-feed-outbox/<UUID>.json` BEFORE writing results. It acknowledges
the latest-state write, then the feed write, then the publication frontier, then
removes the outbox file. Restarts replay exact pending rows before handling new
input. Version/publication clocks advance beyond the last acknowledged frontier,
including after a wall-clock rollback. There must still be exactly one resolver.
Publication batches are limited to 10,000 rows; oversized configuration or direct
calls fail before creating an outbox file, so invalid input cannot wedge recovery.

An unchanged result does not acquire a new publication. Separate
`identity_resolution_checks_v1` rows retain its last lookup time. With a verified
`IDENTITY_REFERENCE_REVISION`, negative graph lookups are reused for that exact
reference snapshot and source-registry configuration. A new revision or registry
change invalidates that reuse; `--refresh` still forces a new lookup. Never reuse
the revision after modifying reference tables or their serving views. Without
that revision the original 24-hour retry policy remains in force.

First negatives, later successful matches, changed identity/person values,
payload changes, and corrections/retractions remain publishable. Suppression
does not silently discard successful-to-negative transitions. A lookup against
the new verified graph is required once before a historical miss can be cached.

Existing-result checks read status/version columns first. Cached decisions and
new IDs do not fetch prior JSON payloads. Only existing candidates requiring
re-evaluation hydrate the complete previous decision; a missing or changed version
fails before publication. Both phases retain global FINAL and replacement-key
filters. Consumer health covers latest results, feed and committed-frontier
queries, retaining legacy scan-limit failures and row-limit code 158.

Primary lookup keys are computed with `cityHash64()` inside ClickHouse. Never
round-trip those UInt64 values through JavaScript JSON numbers: the source can
emit unquoted integers beyond JavaScript's exact range. The resolver revision
includes `exact-primary-uint64-v2`, invalidating negative decisions from the older
lookup logic without pretending the reference dataset changed. After upgrading
from the initial cutover image, revisit its processed interval with explicit
`--start`/`--end` and no production checkpoint; existing successes stay retained.
Independent primary/supplement, tenant and event-metadata reads run together;
company/fallback selection still waits for their inputs and preserves field rules.

## Activation order

1. Finish the independent data migration and legitimately verify
   `state/dataset-ready.json`. Confirm capture/replay continuity and backups.
   Never manufacture that marker or restore an older progress checkpoint.
2. Build/test this branch and apply the additive `deploy/identity-change-feed.sql`
   and scoped grants through the normal schema provisioning process. This does
   not populate the feed or enable the new publisher.
3. Stop the sole resolver worker and wait for any manual resolver to finish.
   From the authoritative original checkout run:

   ```sh
   python3 scripts/bootstrap_identity_feed.py
   python3 scripts/bootstrap_identity_feed.py --execute
   ```

   The first command prints the plan. The second copies current results, compares
   a complete logical fingerprint, and only then acknowledges a frontier. It
   records private verification in `migration/identity-feed-bootstrap.json`.
   Fingerprinting uses 4,096-row blocks and one FINAL merge thread within the
   unchanged 4 GiB limit. A completed copy whose frontier was not yet acknowledged
   is fingerprinted and reused, avoiding a second multi-million-row insertion.
   A partial copy is retried and fully compared. Existing live feed history is never
   reset; a resumable acknowledged baseline must still match completely.
4. Preserve the original worker env/checkpoints privately. Set only these
   non-secret entries in its private configuration:

   ```text
   IDENTITY_CHANGE_FEED_ENABLED=1
   IDENTITY_CHANGE_FEED_OUTBOX_DIR=/app/state/change-feed-outbox
   IDENTITY_REFERENCE_REVISION=<reference_revision from the verified manifest>
   ```

   `scripts/configure.py` preserves additional existing env entries. Rebuild and
   recreate only the approved worker image after the migration owner permits it;
   do not run a blanket Compose reconciliation during migration. Preserve the
   original five-minute scheduler and daily 03:17 backfill.
5. Expose SELECT on both feed tables to the external consumer through the
   approved private reader endpoint/compatibility adapter. Do not expose writer
   credentials or database ports publicly. The dedicated reader enforces
   `readonly=2 CONST`; clients must not override it with `readonly=1` (code 164).
6. The API consumer must apply its reviewed inbox migration, deploy the new
   code, verify endpoint parity, then enable `RKTAD_IDENTITY_READ_SOURCE=change-feed`.
   Its legacy default remains `results`. Do not change or jump its application
   cursor. Source publication, fetched position, and applied position are distinct.

## Tests

```sh
node --test test/*.mjs
python3 -m unittest discover -s test -p test_identity_feed_bootstrap.py
python3 scripts/test_identity_feed.py
python3 scripts/test_existing_lookup.py
python3 scripts/test_migration_final.py
python3 scripts/test_fortnum_identity.py
```

The feed test creates its own network-isolated, CPU/memory-bounded ClickHouse,
seeds 262,144 synthetic records, tests idempotent bootstrap, indexed pagination,
JSON fidelity, committed visibility and additive DDL, then removes its exact
owned container. TERM/HUP also run cleanup. It never uses production credentials
or data. Check for unexpected leftovers without deleting active tests:

```sh
docker ps -a --filter label=leadpipe.identity.feed-test=true
```

The Node tests inject lost acknowledgements after each publication phase,
restart the publisher, verify exact replay, preserve corrections, reject corrupt
state, and verify lookup-check/window accounting. Passing these is not evidence
that production has been activated; record the actual release separately.

The migration FINAL regression uses 800,000 wide synthetic rows in eight
partitions and a 192 MiB query bound. Its fingerprint must equal the unrestricted
reference and retain 100,000 logical replacements across partition boundaries.
Migration verification uses smaller read blocks and one FINAL merge thread;
it preserves global replacement semantics and the existing 4 GiB production cap.
Raw/event tables can verify partitions independently only after their actual
sorting and partition keys match the known layout containing the partition date.
Identity results retain cross-partition FINAL. The fixture checks both layouts
and rejects the partition shortcut after a schema change.
Wide raw/event archives are verified one daily partition per read, with each
successful day checkpointed immediately. This bounds the number of simultaneously
opened parts; smaller row blocks alone do not bound a month-wide read pool.
Raw fingerprints explicitly encode `peer_port` as its null flag and non-null
value, retaining every other field. ClickHouse 24.8 and 26.1 produce different
tuple hashes for the same nullable port, so the legacy `tuple(*)` hash cannot
verify that cross-version copy. The regression runs both pinned server versions
and verifies identical hashes while distinguishing NULL, zero and nonzero ports.
Raw history checkpoints record the fingerprint algorithm; earlier raw days are
reverified using the portable algorithm without deleting their existing evidence.

## Diagnosing lag

Use the dedicated admin config; never print env or credential files. Queries below
contain no customer payloads:

```sh
docker compose exec -T clickhouse clickhouse-client \
  --config-file /run/secrets/admin-client.xml --query \
  "SELECT source,committed_emitted_at,version FROM pixel.identity_change_commits_v1 FINAL"
```

- Source frontier stale: check worker scheduler, dataset readiness, lookup health,
  outbox file count, disk space and private resolver logs. Do not delete pending
  batches. They may contain acknowledged results awaiting publication.
- Source current, API fetched position behind: check the private endpoint, reader
  grants/profile, query bounds and API collector errors.
- Fetched current, applied behind: check API inbox capacity, session builder
  readiness, exact local-event evidence and ownership conflicts. More source
  graph retries will not repair a missing local tracking event.
- A negative cache looks unexpectedly permanent: verify the snapshot revision
  was changed after the last reference/registry import. Preserve evidence and
  perform a bounded reviewed refresh; never reset result versions or checkpoints.

`state/progress.json` still acknowledges complete resolver windows only. An
unchanged persisted result counts as skipped, not a missing acknowledgement.
Backups must include this new outbox directory and all three feed/check tables;
the existing whole-state/native database backup includes them after activation.

## Rollback

The simplest consumer rollback keeps the source publisher running and changes
only API `RKTAD_IDENTITY_READ_SOURCE` back to `results` through its guarded
deployment/configuration process. Both paths share the same application cursor;
the latest-state table is still maintained. Preserve the inbox and fetched
checkpoint for resumption. Legacy historical correction sweeps remain enabled.

For a source publisher failure, stop the sole worker; HTTP capture must continue
buffering durably. Preserve `progress.json`, outbox files, both result stores,
commit frontier, private configuration and backup evidence. Recover pending
publications with the tested publisher before allowing any newer work. A source
code rollback which stops writing the feed creates a publication gap: keep the
consumer on `results` until that gap has been explicitly reconciled and verified.
Do not merely re-enable the feed, rerun baseline over live history, or delete
outbox files. Do not switch the separate standalone migration back without its
own post-cutover JSONL/result reconciliation procedure.
