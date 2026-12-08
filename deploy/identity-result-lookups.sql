-- Additive lookup indexes for consumers of pixel.identity_results_v1, which is
-- ordered only by (source, source_result_id). They answer "which results belong
-- to this page" and "which results belong to this person" without a table scan.
-- They hold keys only. A result's page key never changes; its person can, so a
-- person row may be stale: always confirm status/profile_pid_all by reading the
-- returned ids from identity_results_v1 FINAL. Populated by materialized views
-- on every result insert; the one-time backfill is in docs/RESULT_LOOKUPS.md.
CREATE TABLE IF NOT EXISTS pixel.identity_results_by_page_v1
(
    source LowCardinality(String),
    pppid String,
    source_pixel_id UUID,
    source_result_id String
)
ENGINE = ReplacingMergeTree
ORDER BY (source, pppid, source_pixel_id, source_result_id);

CREATE TABLE IF NOT EXISTS pixel.identity_results_by_person_v1
(
    source LowCardinality(String),
    profile_pid_all String,
    source_result_id String,
    result_version UInt64
)
ENGINE = ReplacingMergeTree(result_version)
ORDER BY (source, profile_pid_all, source_result_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS pixel.identity_results_by_page_mv_v1
TO pixel.identity_results_by_page_v1 AS
SELECT source, pppid, source_pixel_id, source_result_id
FROM pixel.identity_results_v1;

CREATE MATERIALIZED VIEW IF NOT EXISTS pixel.identity_results_by_person_mv_v1
TO pixel.identity_results_by_person_v1 AS
SELECT source, assumeNotNull(profile_pid_all) AS profile_pid_all, source_result_id, result_version
FROM pixel.identity_results_v1
WHERE ifNull(profile_pid_all, '') != '';
