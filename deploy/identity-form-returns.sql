-- Identity's dedicated ClickHouse only. Browser scope stays private. The
-- original provider and original form streams keep their own clocks.
CREATE TABLE IF NOT EXISTS pixel.identity_form_browser_rules_v1
(
    source_result_id String,
    source_pixel_id UUID,
    pppid String,
    scope_key String,
    request_id String,
    loader_ms Int64,
    form_ms Int64,
    submitted Bool,
    seed Bool,
    ordinary Bool,
    checked_at DateTime64(6,'UTC'),
    CONSTRAINT rule_key CHECK match(source_result_id,'^[0-9a-f]{64}$') AND
        ((empty(scope_key) AND empty(request_id) AND NOT seed AND NOT ordinary)
        OR (match(scope_key,'^[0-9a-f]{64}$') AND notEmpty(request_id)
            AND loader_ms>0 AND form_ms BETWEEN loader_ms AND loader_ms+1800000))
)
ENGINE = ReplacingMergeTree(checked_at)
ORDER BY source_result_id;

CREATE TABLE IF NOT EXISTS pixel.identity_form_return_progress_v1
(
    id UInt8,
    start_ms Int64,
    covered_ms Int64,
    revisit_ms Int64,
    version UInt64,
    CONSTRAINT return_progress CHECK id=1 AND start_ms>0 AND covered_ms>=start_ms
        AND (revisit_ms=0 OR (revisit_ms>=start_ms AND revisit_ms<covered_ms))
)
ENGINE = ReplacingMergeTree(version)
ORDER BY id;

CREATE TABLE IF NOT EXISTS pixel.identity_form_return_results_v1
(
    source LowCardinality(String),
    source_result_id String,
    source_pixel_id UUID,
    pppid String,
    action Enum8('assign'=1,'clear'=2),
    submitted Bool,
    anchor_source_result_id Nullable(String),
    anchor_observed_at Nullable(DateTime64(3,'UTC')),
    canonical_sha256 Nullable(String),
    observed_at DateTime64(3,'UTC'),
    loader_observed_at DateTime64(3,'UTC'),
    payload JSON,
    decision_digest String,
    emitted_at DateTime64(6,'UTC'),
    result_version UInt64,
    CONSTRAINT return_key CHECK source='ip_form_return' AND match(source_result_id,'^[0-9a-f]{64}$')
        AND match(decision_digest,'^[0-9a-f]{64}$'),
    CONSTRAINT return_choice CHECK
        (action='clear' AND canonical_sha256 IS NULL AND anchor_source_result_id IS NULL AND anchor_observed_at IS NULL)
        OR (action='assign' AND match(ifNull(canonical_sha256,''),'^[0-9a-f]{64}$')
            AND match(ifNull(anchor_source_result_id,''),'^[0-9a-f]{64}$') AND anchor_observed_at IS NOT NULL
            AND observed_at BETWEEN loader_observed_at AND loader_observed_at + INTERVAL 30 MINUTE)
)
ENGINE = ReplacingMergeTree(result_version)
ORDER BY (source_pixel_id,pppid);

CREATE TABLE IF NOT EXISTS pixel.identity_form_return_changes_v1 AS pixel.identity_form_return_results_v1
ENGINE = ReplacingMergeTree(result_version)
PARTITION BY toYYYYMM(emitted_at)
ORDER BY (source,emitted_at,source_result_id);

CREATE TABLE IF NOT EXISTS pixel.identity_form_return_change_commits_v1 AS pixel.identity_change_commits_v1
ENGINE = ReplacingMergeTree(version)
ORDER BY source;

INSERT INTO pixel.identity_form_return_change_commits_v1
SELECT 'ip_form_return', toDateTime64(0,6,'UTC'), '', toUInt64(0)
WHERE NOT EXISTS (SELECT 1 FROM pixel.identity_form_return_change_commits_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_form_return_changes_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_form_return_results_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_form_return_progress_v1);

GRANT SELECT, INSERT ON pixel.identity_form_browser_rules_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_return_progress_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_return_results_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_return_changes_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_return_change_commits_v1 TO pixel_identity_resolver;
