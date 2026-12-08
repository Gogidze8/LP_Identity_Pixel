-- HOST ClickHouse only (inbound compatibility adapter, like the existing
-- pixel.identity_results_v1 / identity_changes_v1 pass-through tables).
CREATE TABLE IF NOT EXISTS pixel.identity_results_by_page_v1
(
    source LowCardinality(String),
    pppid String,
    source_pixel_id UUID,
    source_result_id String
)
ENGINE = Distributed('identity_pixel_destination', 'pixel', 'identity_results_by_page_v1');

CREATE TABLE IF NOT EXISTS pixel.identity_results_by_person_v1
(
    source LowCardinality(String),
    profile_pid_all String,
    source_result_id String,
    result_version UInt64
)
ENGINE = Distributed('identity_pixel_destination', 'pixel', 'identity_results_by_person_v1');

GRANT SELECT ON pixel.identity_results_by_page_v1 TO intent_api_ro;
GRANT SELECT ON pixel.identity_results_by_person_v1 TO intent_api_ro;
