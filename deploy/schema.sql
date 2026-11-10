CREATE DATABASE IF NOT EXISTS pixel_identity;
CREATE TABLE IF NOT EXISTS pixel_identity.raw_requests
(
    `request_id` String,
    `timestamp` DateTime64(3, 'UTC'),
    `event` String,
    `duration_ms` Float64,
    `http_version` String,
    `encrypted_at_listener` UInt8,
    `peer_address` String,
    `peer_port` Nullable(UInt16),
    `origin_peer_ip` String,
    `origin_scheme` String,
    `method` String,
    `url` String,
    `host` String,
    `raw_headers` String,
    `headers` String,
    `raw_trailers` String,
    `trailers` String,
    `body_encoding` String,
    `body_data` String,
    `body_received_bytes` UInt64,
    `body_captured_bytes` UInt64,
    `body_truncated` UInt8,
    `body_sha256` String,
    `referer` String,
    `origin` String,
    `user_agent` String,
    `x_forwarded_for` String,
    `true_client_ip` String,
    `cf_detected` UInt8,
    `cf_connecting_ip` String,
    `cf_country` String,
    `cf_ray` String,
    `cf_visitor` String,
    `cf_worker` String,
    `response_status` UInt16,
    `response_bytes` UInt64,
    `response_mode` String,
    `error_name` String,
    `error_message` String,
    `error_code` String
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMMDD(timestamp)
ORDER BY (timestamp, request_id)
SETTINGS index_granularity = 8192, simultaneous_parts_removal_limit = 16;

CREATE TABLE IF NOT EXISTS pixel_identity.organized
(
    `request_id` String,
    `event` String,
    `session_id` String,
    `timestamp` DateTime64(3, 'UTC'),
    `host` String,
    `page_url` String,
    `page_path` String,
    `page_query` String,
    `install_id` String,
    `custom_u` String,
    `utm_source` String,
    `utm_medium` String,
    `utm_campaign` String,
    `utm_term` String,
    `utm_content` String,
    `gclid` String,
    `gad_source` String,
    `srsltid` String,
    `fbclid` String,
    `referer` String,
    `user_agent` String,
    `cf_connecting_ip` String,
    `cf_country` String,
    `tag` String,
    `hash_type` String,
    `hash` String,
    `tuid` String,
    `page_ts` UInt64,
    `client_id` String,
    `client_uid` String,
    `body_sha256` String,
    `run_id` String,
    `browser_id` String,
    `resolved_email` String,
    `resolved_first` String,
    `resolved_last` String,
    `resolved_company` String,
    `resolved_job` String,
    `resolved_city` String,
    `resolved_state` String,
    `email_plaintext` String
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMMDD(timestamp)
ORDER BY (session_id, timestamp, request_id, hash_type, hash)
SETTINGS index_granularity = 8192, simultaneous_parts_removal_limit = 16;

CREATE TABLE IF NOT EXISTS pixel_identity.payloads
(
    `request_id` String,
    `received_at` DateTime64(3, 'UTC'),
    `tag` String,
    `payload` String,
    `install_id` String,
    `custom_u` String,
    `md5` String,
    `sha256` String,
    `tuid` String,
    `run_id` String,
    `browser_id` String,
    `email_plaintext` String,
    `page_url` String,
    `page_ts` UInt64,
    `referer` String,
    `cf_connecting_ip` String,
    `cf_country` String,
    `user_agent` String,
    `ver` UInt64 DEFAULT toUnixTimestamp(now())
)
ENGINE = ReplacingMergeTree(ver)
ORDER BY request_id
SETTINGS index_granularity = 8192, simultaneous_parts_removal_limit = 16;

CREATE TABLE IF NOT EXISTS pixel_identity.ingest_status
(
    `request_id` String,
    `raw_done` UInt8 DEFAULT 0,
    `payload_done` UInt8 DEFAULT 0,
    `organized_done` UInt8 DEFAULT 0,
    `attempt_count` UInt16 DEFAULT 0,
    `last_error` String DEFAULT '',
    `updated_at` DateTime DEFAULT now(),
    `ver` UInt64 DEFAULT toUnixTimestamp(now())
)
ENGINE = ReplacingMergeTree(ver)
ORDER BY request_id
SETTINGS index_granularity = 8192, simultaneous_parts_removal_limit = 16;

CREATE TABLE IF NOT EXISTS pixel_identity.rktad_sync_hit_events
(
    `request_id` String,
    `received_at` DateTime64(3, 'UTC'),
    `event_kind` LowCardinality(String),
    `correlation_key` String,
    `pixel_id` String,
    `pixel_id_ok` UInt8,
    `pppid` String,
    `custom_params` String,
    `u_raw` String,
    `u_decode_ok` UInt8,
    `page_url` String,
    `page_host` String,
    `client_ip` String,
    `user_agent` String,
    `accept_language` String,
    `rktad_cookie_id` String,
    `tag` LowCardinality(String),
    `md5` String,
    `sha256` String,
    `email_plaintext` String,
    INDEX pppid_bloom pppid TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX pixel_id_bloom pixel_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMMDD(received_at)
ORDER BY (correlation_key, received_at, request_id)
SETTINGS index_granularity = 8192, simultaneous_parts_removal_limit = 16;

CREATE MATERIALIZED VIEW IF NOT EXISTS pixel_identity.rktad_sync_hit_events_from_raw TO pixel_identity.rktad_sync_hit_events
(
    `request_id` String,
    `received_at` DateTime64(3, 'UTC'),
    `event_kind` String,
    `correlation_key` String,
    `pixel_id` String,
    `pixel_id_ok` UInt8,
    `pppid` String,
    `custom_params` String,
    `u_raw` String,
    `u_decode_ok` UInt8,
    `page_url` String,
    `page_host` String,
    `client_ip` String,
    `user_agent` String,
    `accept_language` String,
    `rktad_cookie_id` String,
    `tag` String,
    `md5` String,
    `sha256` String,
    `email_plaintext` String
)
AS WITH
    splitByChar('?', url)[1] AS request_path,
    (method = 'GET') AND (request_path = '/sync/resolve') AS is_loader,
    if(is_loader, '', tryBase64Decode(body_data)) AS payload_json,
    if(is_loader, extractURLParameter(url, 'i'), JSONExtractString(payload_json, 'i')) AS pixel_id_value,
    if(is_loader, extractURLParameter(url, 'u'), JSONExtractString(payload_json, 'u')) AS u_value,
    tryBase64URLDecode(u_value) AS u_json,
    JSONExtractKeysAndValues(u_json, 'String') AS u_pairs,
    toUInt8((u_value != '') AND match(u_value, '^[A-Za-z0-9_-]+$') AND isValidJSON(u_json) AND (JSONType(u_json) = 'Object') AND (length(JSONExtractKeys(u_json)) = length(u_pairs)) AND (JSONExtractString(u_json, 'pppid') != '')) AS decode_ok,
    if(decode_ok = 1, JSONExtractString(u_json, 'pppid'), '') AS pppid_value,
    if(decode_ok = 1, toJSONString(mapFilter((key, value) -> (key != 'pppid'), mapFromArrays(arrayMap(pair -> (pair.1), u_pairs), arrayMap(pair -> (pair.2), u_pairs)))), '{}') AS custom_params_value,
    if(is_loader, referer, JSONExtractString(payload_json, 'url')) AS page_url_value,
    JSONExtractString(payload_json, 'tag') AS tag_value,
    lowerUTF8(replaceRegexpAll(JSONExtractString(payload_json, 'data', 'email'), concat('^[', regexpQuoteMeta(' '), ']+|[', regexpQuoteMeta(' '), ']+$'), '')) AS normalized_email,
    lower(JSONExtractString(payload_json, 'data', 'md5')) AS posted_md5,
    lower(JSONExtractString(payload_json, 'data', 'sha256')) AS posted_sha256,
    if((tag_value = 'input') AND (normalized_email != ''), lower(hex(MD5(normalized_email))), if(match(posted_md5, '^[0-9a-f]{32}$') AND (NOT match(posted_md5, '^(deadbeef|0+|f+|1234|test|abc)$')), posted_md5, '')) AS md5_value,
    if((tag_value = 'input') AND (normalized_email != ''), lower(hex(SHA256(normalized_email))), if(match(posted_sha256, '^[0-9a-f]{64}$') AND (NOT match(posted_sha256, '^(deadbeef|0+|f+|1234|test|abc)$')), posted_sha256, '')) AS sha256_value,
    if(is_loader, extract(JSONExtractString(headers, 'cookie'), '(?:^|;[ ]*)(?:rktad_id|dsb)=([^;]+)'), JSONExtractString(payload_json, 'b')) AS cookie_id_value
SELECT
    request_id,
    timestamp AS received_at,
    if(is_loader, 'loader', 'identity') AS event_kind,
    if(decode_ok = 1, concat(pixel_id_value, ':', pppid_value), concat('unmatched:', request_id)) AS correlation_key,
    pixel_id_value AS pixel_id,
    toUInt8(match(pixel_id_value, '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$')) AS pixel_id_ok,
    pppid_value AS pppid,
    custom_params_value AS custom_params,
    u_value AS u_raw,
    decode_ok AS u_decode_ok,
    page_url_value AS page_url,
    domain(page_url_value) AS page_host,
    cf_connecting_ip AS client_ip,
    user_agent,
    JSONExtractString(headers, 'accept-language') AS accept_language,
    cookie_id_value AS rktad_cookie_id,
    tag_value AS tag,
    md5_value AS md5,
    sha256_value AS sha256,
    normalized_email AS email_plaintext
FROM pixel_identity.raw_requests
WHERE (lower(host) IN ('cdn.rktad.com', 'fortnum.leadpipe.com')) AND (((method = 'GET') AND (request_path = '/sync/resolve')) OR ((method = 'POST') AND (request_path IN ('/id', '/id/'))));

