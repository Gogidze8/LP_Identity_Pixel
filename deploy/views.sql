CREATE VIEW IF NOT EXISTS pixel_identity.rktad_sync_hits
(
    `hit_id` String,
    `received_at` DateTime64(3, 'UTC'),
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
    `captured_emails` Array(String),
    `resolved_hash_sha256` Array(String),
    `resolved_hash_md5` Array(String),
    `resolved_at` Nullable(DateTime64(3, 'UTC')),
    `loader_request_count` UInt64,
    `identity_post_count` UInt64,
    `duplicate_pair` UInt8
)
AS SELECT
    hit_id,
    hit_received_at AS received_at,
    pixel_id,
    pixel_id_ok,
    pppid,
    custom_params,
    u_raw,
    u_decode_ok,
    if(loader_page_url != '', loader_page_url, identity_page_url) AS page_url,
    if(loader_page_host != '', loader_page_host, identity_page_host) AS page_host,
    client_ip,
    user_agent,
    accept_language,
    rktad_cookie_id,
    captured_emails,
    resolved_hash_sha256,
    resolved_hash_md5,
    resolved_at,
    loader_request_count,
    identity_post_count,
    toUInt8(loader_request_count > 1) AS duplicate_pair
FROM
(
    SELECT
        correlation_key,
        pixel_id,
        pppid,
        argMinIf(request_id, received_at, event_kind = 'loader') AS hit_id,
        minIf(received_at, event_kind = 'loader') AS hit_received_at,
        max(pixel_id_ok) AS pixel_id_ok,
        argMinIf(custom_params, received_at, event_kind = 'loader') AS custom_params,
        argMinIf(u_raw, received_at, event_kind = 'loader') AS u_raw,
        max(u_decode_ok) AS u_decode_ok,
        argMinIf(page_url, received_at, (event_kind = 'loader') AND (page_url != '')) AS loader_page_url,
        argMinIf(page_host, received_at, (event_kind = 'loader') AND (page_host != '')) AS loader_page_host,
        argMaxIf(page_url, received_at, (event_kind = 'identity') AND (page_url != '')) AS identity_page_url,
        argMaxIf(page_host, received_at, (event_kind = 'identity') AND (page_host != '')) AS identity_page_host,
        argMinIf(client_ip, received_at, event_kind = 'loader') AS client_ip,
        argMinIf(user_agent, received_at, event_kind = 'loader') AS user_agent,
        argMinIf(accept_language, received_at, event_kind = 'loader') AS accept_language,
        argMaxIf(rktad_cookie_id, received_at, rktad_cookie_id != '') AS rktad_cookie_id,
        arraySort(groupUniqArrayIf(email_plaintext, email_plaintext != '')) AS captured_emails,
        arraySort(groupUniqArrayIf(sha256, sha256 != '')) AS resolved_hash_sha256,
        arraySort(groupUniqArrayIf(md5, md5 != '')) AS resolved_hash_md5,
        if(countIf((event_kind = 'identity') AND ((sha256 != '') OR (md5 != ''))) = 0, CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))'), toNullable(maxIf(received_at, (event_kind = 'identity') AND ((sha256 != '') OR (md5 != ''))))) AS resolved_at,
        uniqExactIf(request_id, event_kind = 'loader') AS loader_request_count,
        uniqExactIf(request_id, event_kind = 'identity') AS identity_post_count
    FROM pixel_identity.rktad_sync_hit_events_all
    GROUP BY
        correlation_key,
        pixel_id,
        pppid
)
WHERE loader_request_count > 0;
