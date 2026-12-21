-- Inbound host adapter. Two read-only tables, no browser token.
CREATE TABLE IF NOT EXISTS pixel.identity_form_return_changes_v1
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
    result_version UInt64
)
ENGINE = Distributed('identity_pixel_destination','pixel','identity_form_return_changes_v1');

CREATE TABLE IF NOT EXISTS pixel.identity_form_return_change_commits_v1 AS pixel.identity_change_commits_v1
ENGINE = Distributed('identity_pixel_destination','pixel','identity_form_return_change_commits_v1');

GRANT SELECT ON pixel.identity_form_return_changes_v1 TO intent_api_ro;
GRANT SELECT ON pixel.identity_form_return_change_commits_v1 TO intent_api_ro;
