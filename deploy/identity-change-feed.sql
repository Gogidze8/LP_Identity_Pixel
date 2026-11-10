-- Additive consumer feed. The latest-state table retains its original key.
-- Feed rows are immutable publications; FINAL only deduplicates retried writes
-- with the same publication key. The source worker is the sole publisher.
CREATE TABLE IF NOT EXISTS pixel.identity_changes_v1
(
    source LowCardinality(String),
    source_result_id String,
    source_pixel_id UUID,
    pppid String,
    status Enum8('success' = 1, 'not_found' = 2, 'error' = 3),
    canonical_sha256 Nullable(String),
    profile_pid_all Nullable(String),
    observed_at DateTime64(3, 'UTC'),
    loader_observed_at Nullable(DateTime64(3, 'UTC')),
    confidence Nullable(Decimal(5, 4)),
    payload JSON,
    emitted_at DateTime64(6, 'UTC'),
    result_version UInt64
)
ENGINE = ReplacingMergeTree(result_version)
PARTITION BY toYYYYMM(emitted_at)
ORDER BY (source, emitted_at, source_result_id);

-- Readers must cap every page at this acknowledged publication frontier.
-- Never derive it from max(emitted_at) in the feed: an interrupted insert may
-- leave only part of an unacknowledged batch visible there.
CREATE TABLE IF NOT EXISTS pixel.identity_change_commits_v1
(
    source LowCardinality(String),
    committed_emitted_at DateTime64(6, 'UTC'),
    committed_source_result_id String,
    version UInt64
)
ENGINE = ReplacingMergeTree(version)
ORDER BY source;

-- Checking a negative again must not turn an unchanged result into a change.
CREATE TABLE IF NOT EXISTS pixel.identity_resolution_checks_v1
(
    source LowCardinality(String),
    source_result_id String,
    checked_at DateTime64(6, 'UTC'),
    reference_revision String DEFAULT '',
    version UInt64,
    PROJECTION latest_clock (SELECT max(version))
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (source, source_result_id)
SETTINGS deduplicate_merge_projection_mode = 'rebuild';
ALTER TABLE pixel.identity_resolution_checks_v1
  ADD COLUMN IF NOT EXISTS reference_revision String DEFAULT '' AFTER checked_at;
ALTER TABLE pixel.identity_resolution_checks_v1
  MODIFY SETTING deduplicate_merge_projection_mode = 'rebuild';
ALTER TABLE pixel.identity_resolution_checks_v1
  ADD PROJECTION IF NOT EXISTS latest_clock (SELECT max(version));
