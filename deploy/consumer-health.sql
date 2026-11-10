CREATE OR REPLACE VIEW pixel.identity_consumer_health_v1
(
    `failed` UInt64,
    `scan_limit_failures` UInt64,
    `latest_failure` DateTime
)
DEFINER = identity_admin SQL SECURITY DEFINER
AS SELECT
    countIf(exception_code != 0) AS failed,
    countIf(exception_code IN (158, 307)) AS scan_limit_failures,
    maxIf(event_time, exception_code != 0) AS latest_failure
FROM system.query_log
WHERE (event_time >= (now() - toIntervalMinute(10))) AND (user IN ('identity_reader','intent_api_ro')) AND (type IN ('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')) AND (query_kind = 'Select') AND ((position(query, 'identity_results_v1') > 0) OR (position(query, 'identity_changes_v1') > 0) OR (position(query, 'identity_change_commits_v1') > 0));
