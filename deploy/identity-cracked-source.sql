-- Add the indexed, verified email source after primary/supplement lookups.
-- Registration only: this does not run enrichment or backfill identity results.
-- MD5 inputs use this SHA source only through NETNEW.md5_to_sha256.
INSERT INTO pixel.identity_hem_email_sources_v1
SETTINGS async_insert = 0
SELECT
    'crack_cracked_final_sha256', 'fallback', 30, 1,
    'crack', 'cracked_final',
    'sha256', 'lower_hex', 'sha256_lc_hem', 'email',
    CAST(NULL, 'Nullable(String)'), CAST(NULL, 'Nullable(String)'),
    now64(6), toUInt64(toUnixTimestamp64Micro(now64(6)))
WHERE NOT EXISTS
(
    SELECT 1 FROM pixel.identity_hem_email_sources_v1 FINAL
    WHERE source_name = 'crack_cracked_final_sha256'
);
