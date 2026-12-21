-- Dedicated Identity ClickHouse only. Applied explicitly after the
-- existing schema and users. No capture, provider, or existing feed changes.
CREATE TABLE IF NOT EXISTS pixel.identity_form_observations_v1
(
    source_pixel_id UUID,
    pppid String,
    request_id String,
    observed_ms Int64,
    page_host String,
    run_key String,
    agent_key String,
    submitted Bool,
    email String CODEC(ZSTD(3))
)
ENGINE = ReplacingMergeTree
ORDER BY (source_pixel_id, pppid, observed_ms, request_id);

-- One stable, revisable choice per page. "prefer" points into the original
-- provider data. Only an "identify" carries an independent contact payload.
CREATE TABLE IF NOT EXISTS pixel.identity_form_results_v1
(
    source LowCardinality(String),
    source_result_id String,
    source_pixel_id UUID,
    pppid String,
    action Enum8('prefer' = 1, 'identify' = 2, 'clear' = 3),
    submitted Bool,
    preferred_source_result_id Nullable(String),
    canonical_sha256 Nullable(String),
    profile_pid_all Nullable(String),
    observed_at DateTime64(3, 'UTC'),
    loader_observed_at Nullable(DateTime64(3, 'UTC')),
    payload JSON,
    decision_digest String,
    emitted_at DateTime64(6, 'UTC'),
    result_version UInt64,
    CONSTRAINT form_source CHECK source = 'ip_form' AND match(source_result_id, '^[0-9a-f]{64}$')
        AND match(decision_digest, '^[0-9a-f]{64}$'),
    CONSTRAINT form_evidence CHECK (action = 'clear' AND canonical_sha256 IS NULL)
        OR (action != 'clear' AND loader_observed_at IS NOT NULL AND match(ifNull(canonical_sha256, ''), '^[0-9a-f]{64}$')),
    CONSTRAINT form_selection CHECK (action = 'prefer' AND match(ifNull(preferred_source_result_id, ''), '^[0-9a-f]{64}$'))
        OR (action != 'prefer' AND preferred_source_result_id IS NULL),
    CONSTRAINT form_profile CHECK profile_pid_all IS NULL
        OR (action = 'identify' AND match(profile_pid_all, '^[0-9a-f]{32}$'))
)
ENGINE = ReplacingMergeTree(result_version)
ORDER BY (source_pixel_id, pppid);

CREATE TABLE IF NOT EXISTS pixel.identity_form_changes_v1 AS pixel.identity_form_results_v1
ENGINE = ReplacingMergeTree(result_version)
PARTITION BY toYYYYMM(emitted_at)
ORDER BY (source, emitted_at, source_result_id);

CREATE TABLE IF NOT EXISTS pixel.identity_form_change_commits_v1 AS pixel.identity_change_commits_v1
ENGINE = ReplacingMergeTree(version)
ORDER BY source;

-- Only a genuinely empty feed can start at zero. Never reset a lost frontier.
INSERT INTO pixel.identity_form_change_commits_v1
SELECT 'ip_form', toDateTime64(0, 6, 'UTC'), '', toUInt64(0)
WHERE NOT EXISTS (SELECT 1 FROM pixel.identity_form_change_commits_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_form_changes_v1)
  AND NOT EXISTS (SELECT 1 FROM pixel.identity_form_results_v1);

GRANT SELECT ON pixel.identity_results_by_page_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_observations_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_results_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_changes_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_form_change_commits_v1 TO pixel_identity_resolver;

-- Private current outcome per eligible page. Distinct successful canonical
-- emails are the denominator for competition, independent of provider count.
-- No email, profile, browser identifier, IP or raw page key in this ledger.
CREATE TABLE IF NOT EXISTS pixel.identity_form_evaluations_v1
(
    source_result_id String,
    first_form_at DateTime64(3, 'UTC'),
    submitted Bool,
    provider_people UInt32,
    outcome LowCardinality(String),
    checked_at DateTime64(6, 'UTC') DEFAULT now64(6),
    CONSTRAINT valid_form_evaluation CHECK match(source_result_id, '^[0-9a-f]{64}$')
        AND (outcome != 'prefer' OR provider_people > 1)
        AND (outcome != 'identify' OR provider_people = 0)
)
ENGINE = ReplacingMergeTree(checked_at)
ORDER BY source_result_id;

GRANT SELECT, INSERT ON pixel.identity_form_evaluations_v1 TO pixel_identity_resolver;
