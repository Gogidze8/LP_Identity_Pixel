# Result lookup tables (page and person)

Live since 2026-12-08 22:33 UTC. `pixel.identity_results_v1` is ordered by
`(source, source_result_id)` only, so "which results belong to this page/person"
scanned the whole table. Two key-only tables now answer those questions.

| Table | Order key | Columns |
|---|---|---|
| `pixel.identity_results_by_page_v1` | `(source, pppid, source_pixel_id, source_result_id)` | those four |
| `pixel.identity_results_by_person_v1` | `(source, profile_pid_all, source_result_id)` | those three plus `result_version` |

Materialized views on `identity_results_v1` fill both on every result insert
(`deploy/identity-result-lookups.sql`). The resolver needs no extra grants and no
code change. Consumers read them through the host pass-through tables of the same
names (`deploy/host-result-lookups-compat.sql`); `intent_api_ro` has SELECT.

## How to query

```sql
SELECT source_result_id FROM pixel.identity_results_by_page_v1
WHERE source = 'rktad' AND pppid IN (...);            -- optionally AND source_pixel_id IN (...)

SELECT source_result_id FROM pixel.identity_results_by_person_v1
WHERE source = 'rktad' AND profile_pid_all IN (...);
```

- Always filter on `source` and the leading key. The reader account's 10M-row scan
  limit rejects unfiltered reads of the page table (12.8M rows).
- Duplicate rows for one key can appear until parts merge. Use `DISTINCT` or `FINAL`.
- **Person rows can be stale.** A result's page never changes, but its person can
  change or be withdrawn, and the old row stays. Treat a lookup as a candidate list:
  read the returned ids from `identity_results_v1 FINAL` and keep those whose
  `status` and `profile_pid_all` still match. Rows are never missing for the
  current person of a result.

## Backfill and verification (2026-12-08)

Views were created first, then each `identity_results_v1` partition was copied in
with `INSERT ... SELECT ... WHERE _partition_id = '<YYYYMM>'` (overlap deduplicates).
Verified afterwards: 12,841,368 page rows for 12,841,368 results, 7,250,395 person
rows for 7,250,395 results with a person, zero current results missing from either.
Measured on the identity database: 500 pages in 54 ms, 500 persons in 22 ms; a
single-key read through the host path takes 7 ms. Sizes: 1.04 GiB and 528 MiB.
The DDL and access rules were first tested in an isolated, network-less container
of the same ClickHouse image.

To rebuild from scratch, truncate only these two tables and repeat the per-partition
copy; never touch `identity_results_v1` for this.
