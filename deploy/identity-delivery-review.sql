-- Read-only comparison of randomized browser runs with the same 30s grace.
-- Use UTC bounds and the same release marker for both arms.
WITH
    toDateTime({start:String}, 'UTC') AS window_start,
    least(toDateTime({end:String}, 'UTC'), now() - INTERVAL 30 SECOND) AS window_end
SELECT arm, leg, count() AS starts, countIf(positive) AS reported_positive,
       countIf(positive AND delivered) AS positive_with_payload,
       countIf(positive AND NOT delivered) AS positive_without_payload,
       countIf(failed) AS provider_errors,
       countIf(NOT (positive OR failed OR empty_result)) AS missing_terminal
FROM (
    SELECT install_id, run_id, JSONExtractString(payload,'delivery_arm') AS arm,
           if(tag='h', JSONExtractString(payload,'data','leg'),tag) AS leg,
           minIf(received_at, tag='h' AND JSONExtractString(payload,'data','st')='start') AS started,
           countIf(tag='h' AND JSONExtractString(payload,'data','st')='ok') > 0 AS positive,
           countIf(tag='h' AND JSONExtractString(payload,'data','st')='err') > 0 AS failed,
           countIf(tag='h' AND JSONExtractString(payload,'data','st')='empty') > 0 AS empty_result,
           countIf(tag IN ('li','td','fxf')) > 0 AS delivered
    FROM pixel_identity.payloads
    WHERE received_at >= window_start AND received_at < window_end + INTERVAL 30 SECOND
      AND JSONExtractUInt(payload,'delivery_version')=1
      AND match(run_id,'^[0-9a-f]{8}-[0-9a-f-]{27}$')
      AND arm IN ('receipt','beacon') AND leg IN ('li','td','fxf')
    GROUP BY install_id, run_id, arm, leg
    HAVING started >= window_start AND started < window_end
)
GROUP BY arm, leg ORDER BY arm, leg
SETTINGS readonly=1, max_threads=2, max_execution_time=120, max_memory_usage=2147483648
FORMAT JSONEachRow
