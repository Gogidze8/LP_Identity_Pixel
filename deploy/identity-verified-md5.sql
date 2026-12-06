-- Independent, indexed MD5 access to verified owned email/reference data.
-- Duplicate edges are harmless; the resolver rejects multiple canonical SHA256s.
CREATE TABLE IF NOT EXISTS pixel.identity_verified_md5_lookup_v1
(
    md5_bin FixedString(16),
    sha_bin FixedString(32),
    email String CODEC(ZSTD(3))
)
ENGINE = ReplacingMergeTree
ORDER BY (md5_bin, sha_bin, email)
SETTINGS index_granularity = 1024;

CREATE TABLE IF NOT EXISTS pixel.identity_verified_sha256_lookup_v1
(
    sha_bin FixedString(32),
    md5_bin FixedString(16),
    email String CODEC(ZSTD(3))
)
ENGINE = ReplacingMergeTree
ORDER BY (sha_bin, md5_bin, email)
SETTINGS index_granularity = 1024;

-- A verified email imported by either hash is available through both indexes.
CREATE MATERIALIZED VIEW IF NOT EXISTS pixel.identity_verified_sha256_from_md5_v1
TO pixel.identity_verified_sha256_lookup_v1
AS SELECT sha_bin, md5_bin, email
FROM pixel.identity_verified_md5_lookup_v1;

-- Future inserts into the owned reference copy become lookup-ready automatically.
-- Historical rows are seeded explicitly after validation; never use POPULATE.
CREATE MATERIALIZED VIEW IF NOT EXISTS pixel.identity_verified_md5_from_cracked_v1
TO pixel.identity_verified_md5_lookup_v1
AS SELECT
    unhex(lower(md5_lc_hem)) AS md5_bin,
    unhex(lower(sha256_lc_hem)) AS sha_bin,
    lowerUTF8(trimBoth(email)) AS email
FROM crack.cracked_final
WHERE hash_verified = 1
    AND position(lowerUTF8(trimBoth(email)), '@') > 0
    AND match(lower(md5_lc_hem), '^[0-9a-f]{32}$')
    AND match(lower(sha256_lc_hem), '^[0-9a-f]{64}$')
    AND lower(hex(MD5(lowerUTF8(trimBoth(email))))) = lower(md5_lc_hem)
    AND lower(hex(SHA256(lowerUTF8(trimBoth(email))))) = lower(sha256_lc_hem);
