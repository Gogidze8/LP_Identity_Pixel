> Historical deployment notes. Current operations: [standalone architecture and recovery](STANDALONE.md) and [DEPLOYMENT.txt](../DEPLOYMENT.txt). Older cron, image, database, and cross-project references below are not current instructions.

# Additional cracked-email identity source

**VERSION: v1** · 2026-09-16
CHANGELOG:
- v1: enable the indexed source after existing profile sources, test without writing historical results

## Source and behavior

The host-wide ClickHouse instance contains `crack.cracked_final` with
`sha256_lc_hem String`, `md5_lc_hem String`, `email String`, and
`hash_verified UInt8`. Its engine is `ReplacingMergeTree`, sorted by
`sha256_lc_hem`. At verification it had 20,013,514 physical rows. A read-only
full scan found every row flagged verified, with both hashes matching the
lowercased, trimmed email; no SHA formatting or hash mismatch was found.
This is a snapshot check, not a constraint on future source inserts.

`pixel.identity_hem_email_sources_v1` now enables
`crack_cracked_final_sha256` as a priority-30 fallback. The priority-10 primary
`elixir_serving_current` and priority-20 supplement `elixir_flat` remain
unchanged. Fallback is attempted only when neither existing profile source
returns a row for the canonical hash (or no canonical hash is available).
It does not fill an empty email in an otherwise existing primary/supplement row.

SHA-256 inputs query the source directly. MD5 inputs can use it when the
existing `NETNEW.md5_to_sha256` bridge supplies an unambiguous canonical
SHA-256. MD5 values absent from that bridge do not search this source's
unindexed MD5 column. No derived MD5 table or bulk copy was created.

`lookupFallback` verifies each normalized returned email against the requested
hash. A fallback match supplies an email and canonical hash, with
`field_sources.email = crack_cracked_final_sha256`. It supplies no person PID
or other profile attributes. Existing ambiguous-bridge and hash/email errors
remain errors. Original input hashes, exact page correlation, and immutable
result IDs retain their existing behavior.

## Activation and schedule

The host-side resolver runs this repository's source directly; browser or
listener deployment is unnecessary. Apply only the additive registration:

```bash
flock -n tmp/identity-enrich.lock clickhouse-client --multiquery < deploy/identity-cracked-source.sql
```

The SQL adds the row only if its source name is absent; it does not re-enable
an intentionally disabled existing row. Production activation was verified
at 2026-09-16 14:45 UTC. Before/after registry, DDL and crontab evidence is in
the private `backups/identity-cracked-source-20260916T144516Z/` directory.
Both original registry entries, source/result DDL and crontab matched exactly.

No manual backfill or result insertion was run for this change. Normal
five-minute recent-event enrichment will load the new registry. The existing
03:17 UTC daily `--backfill` schedule was left unchanged and will also load
the new source on its next run, subject to existing skip/retry rules.
Already-successful results are not refreshed by this change.

## Verification

```bash
npm test
node scripts/test_identity_cracked_source.mjs
scripts/run_identity_enrich.sh --dry-run --since-minutes 30 --limit 100
```

All 100 unit tests passed, including six new fallback tests covering direct
SHA resolution, bridged and unbridged MD5, email/hash validation, source
precedence, retained errors, binary MD5 compatibility and stable result IDs.
An isolated disposable ClickHouse registry accepted the registration twice
with exactly one new physical row and unchanged existing source entries.

The read-only source check verified 100 real source emails and resolved 200
synthetic candidates in memory. Its MD5 candidates are supplied the sampled
canonical hashes explicitly; this tests fallback handling, not actual
NETNEW bridge coverage. `EXPLAIN indexes=1` confirmed primary-key pruning.
The script passes `readonly=1` and never inserts results or prints emails.
These checks do not measure incremental production match coverage.
The production recent-window dry run loaded and validated all three enabled
sources: 100 candidates seen, 100 already handled and skipped, zero processed,
zero inserted, and zero errors. The live fallback lookup itself was exercised
by the separate read-only source check above.
