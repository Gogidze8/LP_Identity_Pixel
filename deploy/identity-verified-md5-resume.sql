-- Explicit, repeat-safe historical seed; source and old bridge remain untouched.
-- Identical rerun rows converge under ReplacingMergeTree and are deduped by readers.
INSERT INTO pixel.identity_verified_md5_lookup_v1
SELECT
    unhex(lower(md5_lc_hem)) AS md5_bin,
    unhex(lower(sha256_lc_hem)) AS sha_bin,
    lowerUTF8(trimBoth(email)) AS email
FROM crack.cracked_final FINAL
PREWHERE CAST(unhex(lower(sha256_lc_hem)), 'FixedString(32)') NOT IN
    (SELECT sha_bin FROM pixel.identity_verified_md5_lookup_v1)
WHERE hash_verified = 1
    AND position(lowerUTF8(trimBoth(email)), '@') > 0
    AND match(lower(md5_lc_hem), '^[0-9a-f]{32}$')
    AND match(lower(sha256_lc_hem), '^[0-9a-f]{64}$')
    AND lower(hex(MD5(lowerUTF8(trimBoth(email))))) = lower(md5_lc_hem)
    AND lower(hex(SHA256(lowerUTF8(trimBoth(email))))) = lower(sha256_lc_hem)
SETTINGS async_insert=0, max_threads=4, max_memory_usage=8589934592, max_execution_time=900;

-- A timed-out materialized-view insertion can leave one index behind the other.
-- Reconcile after the source resume; never delete already acknowledged edges.
INSERT INTO pixel.identity_verified_sha256_lookup_v1
SELECT sha_bin,md5_bin,email FROM pixel.identity_verified_md5_lookup_v1 FINAL
WHERE sha_bin NOT IN (SELECT sha_bin FROM pixel.identity_verified_sha256_lookup_v1)
SETTINGS async_insert=0,max_threads=4,max_memory_usage=8589934592,max_execution_time=900;
