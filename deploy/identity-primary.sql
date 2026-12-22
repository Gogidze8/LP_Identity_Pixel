-- Optional, forward-only, derived data. No triggers on the existing feeds.
CREATE TABLE IF NOT EXISTS pixel.identity_primary_results_v1 AS pixel.identity_changes_v1
ENGINE = ReplacingMergeTree(result_version)
ORDER BY (source,source_result_id)
SETTINGS index_granularity=256;
CREATE TABLE IF NOT EXISTS pixel.identity_primary_changes_v1 AS pixel.identity_changes_v1
ENGINE = ReplacingMergeTree(result_version)
PARTITION BY toYYYYMM(emitted_at)
ORDER BY (source,emitted_at,source_result_id)
SETTINGS index_granularity=512;
CREATE TABLE IF NOT EXISTS pixel.identity_primary_change_commits_v1 AS pixel.identity_change_commits_v1
ENGINE = ReplacingMergeTree(version) ORDER BY source;
CREATE TABLE IF NOT EXISTS pixel.identity_primary_results_by_person_v1 AS pixel.identity_results_by_person_v1
ENGINE = ReplacingMergeTree(result_version) ORDER BY (source,profile_pid_all,source_result_id)
SETTINGS index_granularity=256;
CREATE MATERIALIZED VIEW IF NOT EXISTS pixel.identity_primary_person_mv_v1 TO pixel.identity_primary_results_by_person_v1 AS
SELECT source,assumeNotNull(profile_pid_all) AS profile_pid_all,source_result_id,result_version
FROM pixel.identity_primary_results_v1 WHERE status='success' AND notEmpty(ifNull(profile_pid_all,''));
CREATE TABLE IF NOT EXISTS pixel.identity_primary_results_by_page_v1 AS pixel.identity_results_by_page_v1
ENGINE = ReplacingMergeTree ORDER BY (source,pppid,source_pixel_id,source_result_id)
SETTINGS index_granularity=256;
CREATE MATERIALIZED VIEW IF NOT EXISTS pixel.identity_primary_page_mv_v1 TO pixel.identity_primary_results_by_page_v1 AS
SELECT source,pppid,source_pixel_id,source_result_id FROM pixel.identity_primary_results_v1;

-- Private working set. Read by page, never a scan of the graph or raw provider results.
CREATE TABLE IF NOT EXISTS pixel.identity_primary_candidates_v1
(
    source_pixel_id UUID, pppid String, source_result_id String,
    body String CODEC(ZSTD(3)), version UInt64
) ENGINE=ReplacingMergeTree(version) ORDER BY (source_pixel_id,pppid,source_result_id)
SETTINGS index_granularity=128;

-- Append-only reverse membership ensures an old scope is also revisited on a
-- correction or retry. Candidate scope keys never leave the dedicated server.
CREATE TABLE IF NOT EXISTS pixel.identity_primary_scopes_v1
(
    source_pixel_id UUID, pppid String, scope_key String
) ENGINE=ReplacingMergeTree ORDER BY (source_pixel_id,pppid,scope_key)
SETTINGS index_granularity=128;

CREATE TABLE IF NOT EXISTS pixel.identity_primary_history_v1
(
    scope_key String, source_pixel_id UUID, pppid String, body String CODEC(ZSTD(3)), version UInt64
) ENGINE=ReplacingMergeTree(version) ORDER BY (scope_key,source_pixel_id,pppid)
SETTINGS index_granularity=128;

CREATE TABLE IF NOT EXISTS pixel.identity_primary_scores_v1
(
    source_pixel_id UUID, pppid String, loader_ms Int64,
    reason LowCardinality(String), candidates UInt32, agreement LowCardinality(String),
    submitted_key String, consensus String, repeated String, li String, fxf String, td String,
    prior_pair LowCardinality(String), prior_consensus String, prior_repeated String,
    prior_li String, prior_fxf String, prior_td String,
    decision String, version UInt64
) ENGINE=ReplacingMergeTree(version) ORDER BY (source_pixel_id,pppid)
SETTINGS index_granularity=256;

CREATE TABLE IF NOT EXISTS pixel.identity_primary_progress_v1
(
    id UInt8, state String CODEC(ZSTD(3)), version UInt64
) ENGINE=ReplacingMergeTree(version) ORDER BY id;

INSERT INTO pixel.identity_primary_change_commits_v1
SELECT 'rktad',toDateTime64(0,6,'UTC'),'',toUInt64(0)
WHERE NOT EXISTS (SELECT 1 FROM pixel.identity_primary_change_commits_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_primary_changes_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_primary_results_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_primary_progress_v1);

GRANT SELECT, INSERT ON pixel.identity_primary_changes_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_primary_change_commits_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_primary_results_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_primary_candidates_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_primary_scopes_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_primary_history_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_primary_scores_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_primary_progress_v1 TO pixel_identity_resolver;
