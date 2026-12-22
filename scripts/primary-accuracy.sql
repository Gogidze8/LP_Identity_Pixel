-- Private diagnostic, only aggregate counts leave the query. A later
-- submission is an email comparison, never a proof of personal identity.
-- Count one first submission per pixel, submitted address and predictor.
WITH pairs AS
(
    SELECT source_pixel_id,submitted_key,loader_ms,pppid,
           arrayJoin([('li',prior_li),('td',prior_td),('fxf',prior_fxf),
                      (prior_pair,prior_consensus),('repeat',prior_repeated)]) AS prediction
    FROM pixel.identity_primary_scores_v1 FINAL
    WHERE notEmpty(submitted_key) AND loader_ms>=toUnixTimestamp64Milli(now64(3)-INTERVAL 30 DAY)
),
examples AS
(
    SELECT source_pixel_id,submitted_key,prediction.1 AS predictor,
           argMin(prediction.2,tuple(loader_ms,pppid)) AS predicted
    FROM pairs WHERE notEmpty(prediction.2)
    GROUP BY source_pixel_id,submitted_key,predictor
)
SELECT source_pixel_id,predictor,count() AS submitted,countIf(predicted=submitted_key) AS matched,
       round(100*matched/submitted,2) AS exact_pct
FROM examples GROUP BY source_pixel_id,predictor ORDER BY source_pixel_id,predictor
SETTINGS max_threads=2,max_execution_time=15,max_memory_usage=1073741824;
