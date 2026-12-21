-- Host ClickHouse inbound compatibility adapter. No provider writes.
CREATE TABLE IF NOT EXISTS pixel.identity_form_changes_v1
(
    source LowCardinality(String), source_result_id String, source_pixel_id UUID, pppid String,
    action Enum8('prefer' = 1, 'identify' = 2, 'clear' = 3), submitted Bool,
    preferred_source_result_id Nullable(String), canonical_sha256 Nullable(String), profile_pid_all Nullable(String),
    observed_at DateTime64(3, 'UTC'), loader_observed_at Nullable(DateTime64(3, 'UTC')),
    payload JSON, decision_digest String, emitted_at DateTime64(6, 'UTC'), result_version UInt64
)
ENGINE = Distributed('identity_pixel_destination', 'pixel', 'identity_form_changes_v1');

CREATE TABLE IF NOT EXISTS pixel.identity_form_change_commits_v1 AS pixel.identity_change_commits_v1
ENGINE = Distributed('identity_pixel_destination', 'pixel', 'identity_form_change_commits_v1');

GRANT SELECT ON pixel.identity_form_changes_v1 TO intent_api_ro;
GRANT SELECT ON pixel.identity_form_change_commits_v1 TO intent_api_ro;
