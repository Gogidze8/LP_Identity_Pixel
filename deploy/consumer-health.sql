CREATE OR REPLACE VIEW pixel.identity_consumer_health_v1
(
    `failed` UInt64,
    `scan_limit_failures` UInt64,
    `latest_failure` DateTime
)
DEFINER = identity_admin SQL SECURITY DEFINER
AS SELECT
    count() AS failed,
    countIf(exception_code IN (158, 307)) AS scan_limit_failures,
    max(event_time) AS latest_failure
FROM system.query_log
PREWHERE event_date >= toDate(now() - INTERVAL 10 MINUTE)
    AND event_time >= now() - INTERVAL 10 MINUTE
    AND exception_code != 0
    AND user IN ('identity_reader','intent_api_ro')
    AND type IN ('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')
    AND query_kind = 'Select'
-- Failed parses may have no resolved table names. Keep the text fallback.
WHERE hasAny(tables, ['pixel.identity_results_v1', 'pixel.identity_changes_v1',
    'pixel.identity_change_commits_v1', 'pixel.identity_results_by_page_v1', 'pixel.identity_results_by_person_v1'])
    OR position(query, 'identity_results_v1') > 0
    OR position(query, 'identity_changes_v1') > 0
    OR position(query, 'identity_change_commits_v1') > 0
    OR position(query, 'identity_results_by_page_v1') > 0
    OR position(query, 'identity_results_by_person_v1') > 0;
