-- Add the Leadpipe identity alias without dropping the live feed or target.
SET allow_experimental_alter_materialized_view_structure = 1;
ALTER TABLE datasdk.rktad_sync_hit_events_from_raw MODIFY QUERY
WITH
    splitByChar('?', url)[1] AS request_path,
    method = 'GET' AND request_path = '/sync/resolve' AS is_loader,
    if(is_loader, '', tryBase64Decode(body_data)) AS payload_json,
    if(is_loader, extractURLParameter(url, 'i'), JSONExtractString(payload_json, 'i')) AS pixel_id_value,
    if(is_loader, extractURLParameter(url, 'u'), JSONExtractString(payload_json, 'u')) AS u_value,
    tryBase64URLDecode(u_value) AS u_json,
    JSONExtractKeysAndValues(u_json, 'String') AS u_pairs,
    toUInt8(
        u_value != ''
        AND match(u_value, '^[A-Za-z0-9_-]+$')
        AND isValidJSON(u_json)
        AND JSONType(u_json) = 'Object'
        AND length(JSONExtractKeys(u_json)) = length(u_pairs)
        AND JSONExtractString(u_json, 'pppid') != ''
    ) AS decode_ok,
    if(decode_ok = 1, JSONExtractString(u_json, 'pppid'), '') AS pppid_value,
    if(
        decode_ok = 1,
        toJSONString(mapFilter(
            (key, value) -> key != 'pppid',
            mapFromArrays(arrayMap(pair -> pair.1, u_pairs), arrayMap(pair -> pair.2, u_pairs))
        )),
        '{}'
    ) AS custom_params_value,
    if(is_loader, referer, JSONExtractString(payload_json, 'url')) AS page_url_value,
    JSONExtractString(payload_json, 'tag') AS tag_value,
    lowerUTF8(trim(BOTH ' ' FROM JSONExtractString(payload_json, 'data', 'email'))) AS normalized_email,
    lower(JSONExtractString(payload_json, 'data', 'md5')) AS posted_md5,
    lower(JSONExtractString(payload_json, 'data', 'sha256')) AS posted_sha256,
    if(
        tag_value = 'input' AND normalized_email != '',
        lower(hex(MD5(normalized_email))),
        if(
            match(posted_md5, '^[0-9a-f]{32}$')
            AND NOT match(posted_md5, '^(deadbeef|0+|f+|1234|test|abc)$'),
            posted_md5,
            ''
        )
    ) AS md5_value,
    if(
        tag_value = 'input' AND normalized_email != '',
        lower(hex(SHA256(normalized_email))),
        if(
            match(posted_sha256, '^[0-9a-f]{64}$')
            AND NOT match(posted_sha256, '^(deadbeef|0+|f+|1234|test|abc)$'),
            posted_sha256,
            ''
        )
    ) AS sha256_value,
    if(
        is_loader,
        extract(JSONExtractString(headers, 'cookie'), '(?:^|;[ ]*)(?:rktad_id|dsb)=([^;]+)'),
        JSONExtractString(payload_json, 'b')
    ) AS cookie_id_value
SELECT
    request_id,
    timestamp AS received_at,
    if(is_loader, 'loader', 'identity') AS event_kind,
    if(
        decode_ok = 1,
        concat(pixel_id_value, ':', pppid_value),
        concat('unmatched:', request_id)
    ) AS correlation_key,
    pixel_id_value AS pixel_id,
    toUInt8(match(
        pixel_id_value,
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
    )) AS pixel_id_ok,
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
FROM datasdk.raw_requests
WHERE lower(host) IN ('cdn.rktad.com', 'fortnum.leadpipe.com')
  AND (
      (method = 'GET' AND request_path = '/sync/resolve')
      OR (method = 'POST' AND request_path IN ('/id', '/id/'))
  );
