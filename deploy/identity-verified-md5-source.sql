-- Activate only after the indexed table has been created and verified.
INSERT INTO pixel.identity_hem_email_sources_v1
SETTINGS async_insert=0
SELECT 'verified_email_md5_v1', 'fallback', 40, 1,
    'pixel', 'identity_verified_md5_lookup_v1',
    'md5', 'binary', 'md5_bin', 'email',
    CAST(NULL, 'Nullable(String)'), CAST(NULL, 'Nullable(String)'),
    now64(6), toUInt64(toUnixTimestamp64Micro(now64(6)))
WHERE NOT EXISTS (
    SELECT 1 FROM pixel.identity_hem_email_sources_v1 FINAL
    WHERE source_name='verified_email_md5_v1'
);

INSERT INTO pixel.identity_hem_email_sources_v1
SETTINGS async_insert=0
SELECT 'verified_email_sha256_v1', 'fallback', 35, 1,
    'pixel', 'identity_verified_sha256_lookup_v1',
    'sha256', 'binary', 'sha_bin', 'email',
    CAST(NULL, 'Nullable(String)'), CAST(NULL, 'Nullable(String)'),
    now64(6), toUInt64(toUnixTimestamp64Micro(now64(6)))
WHERE NOT EXISTS (
    SELECT 1 FROM pixel.identity_hem_email_sources_v1 FINAL
    WHERE source_name='verified_email_sha256_v1'
);
