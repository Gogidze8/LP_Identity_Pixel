CREATE DATABASE IF NOT EXISTS pixel;

CREATE TABLE IF NOT EXISTS pixel.identity_results_v1
(
    source_result_id       String,
    source                 LowCardinality(String),
    source_pixel_id        UUID,
    pppid                  String,
    client_ip              Nullable(String),
    user_agent             Nullable(String) CODEC(ZSTD(3)),
    page_url               Nullable(String) CODEC(ZSTD(3)),
    page_host              Nullable(String),
    loader_observed_at     Nullable(DateTime64(3, 'UTC')),

    input_hash_type        Enum8('sha256' = 1, 'md5' = 2),
    input_hash             String,
    canonical_sha256       Nullable(String),
    profile_pid_all        Nullable(String),

    source_org_id          Nullable(UUID),
    source_whitelabel_id   Nullable(UUID),
    source_domain          Nullable(String),
    source_org_slug        Nullable(String),
    source_whitelabel_slug Nullable(String),

    static_params          JSON,
    custom_params          JSON,

    status Enum8(
        'success' = 1,
        'not_found' = 2,
        'error' = 3
    ),
    error_code             Nullable(String),
    error_message          Nullable(String),
    confidence             Nullable(Decimal(5, 4)),

    observed_at            DateTime64(3, 'UTC'),
    completed_at           Nullable(DateTime64(3, 'UTC')),
    updated_at             DateTime64(6, 'UTC'),
    emitted_at             DateTime64(6, 'UTC'),
    result_version         UInt64,

    payload                JSON,
    raw_payload            Nullable(String) CODEC(ZSTD(6)),
    source_snapshot        Nullable(String) CODEC(ZSTD(6)),
    field_sources          JSON,

    INDEX pppid_bloom pppid TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX client_ip_bloom client_ip TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX page_host_bloom page_host TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX sha256_bloom canonical_sha256 TYPE bloom_filter(0.001) GRANULARITY 1,
    INDEX profile_pid_bloom profile_pid_all TYPE bloom_filter(0.001) GRANULARITY 1,
    INDEX emitted_minmax emitted_at TYPE minmax GRANULARITY 1,

    CONSTRAINT valid_input_hash CHECK
        (
            input_hash_type = 'sha256'
            AND match(input_hash, '^[0-9a-f]{64}$')
        )
        OR
        (
            input_hash_type = 'md5'
            AND match(input_hash, '^[0-9a-f]{32}$')
        ),

    CONSTRAINT valid_success CHECK
        status != 'success'
        OR
        (
            canonical_sha256 IS NOT NULL
            AND match(canonical_sha256, '^[0-9a-f]{64}$')
        ),

    CONSTRAINT valid_profile_pid CHECK
        profile_pid_all IS NULL OR match(profile_pid_all, '^[0-9a-f]{32}$'),

    CONSTRAINT valid_confidence CHECK
        confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
)
ENGINE = ReplacingMergeTree(result_version)
PARTITION BY toYYYYMM(observed_at)
ORDER BY (source, source_result_id);

-- Upgrade an existing v1 table in place. The canonical source person ID keeps
-- all HEM observations intact while allowing exact person-level grouping.
ALTER TABLE pixel.identity_results_v1
    ADD COLUMN IF NOT EXISTS profile_pid_all Nullable(String) AFTER canonical_sha256;

ALTER TABLE pixel.identity_results_v1
    ADD COLUMN IF NOT EXISTS client_ip Nullable(String) AFTER pppid;

ALTER TABLE pixel.identity_results_v1
    ADD COLUMN IF NOT EXISTS user_agent Nullable(String) CODEC(ZSTD(3)) AFTER client_ip;

ALTER TABLE pixel.identity_results_v1
    ADD COLUMN IF NOT EXISTS page_url Nullable(String) CODEC(ZSTD(3)) AFTER user_agent;

ALTER TABLE pixel.identity_results_v1
    ADD COLUMN IF NOT EXISTS page_host Nullable(String) AFTER page_url;

ALTER TABLE pixel.identity_results_v1
    ADD COLUMN IF NOT EXISTS loader_observed_at Nullable(DateTime64(3, 'UTC')) AFTER page_host;

ALTER TABLE pixel.identity_results_v1
    ADD INDEX IF NOT EXISTS profile_pid_bloom profile_pid_all TYPE bloom_filter(0.001) GRANULARITY 1;

ALTER TABLE pixel.identity_results_v1
    ADD INDEX IF NOT EXISTS client_ip_bloom client_ip TYPE bloom_filter(0.01) GRANULARITY 4;

ALTER TABLE pixel.identity_results_v1
    ADD INDEX IF NOT EXISTS page_host_bloom page_host TYPE bloom_filter(0.01) GRANULARITY 4;

ALTER TABLE pixel.identity_results_v1
    ADD CONSTRAINT IF NOT EXISTS valid_profile_pid
        CHECK profile_pid_all IS NULL OR match(profile_pid_all, '^[0-9a-f]{32}$');

CREATE TABLE IF NOT EXISTS pixel.identity_pixel_tenants_v1
(
    source                 LowCardinality(String),
    source_pixel_id        UUID,
    source_org_id          Nullable(UUID),
    source_whitelabel_id   Nullable(UUID),
    source_domain          Nullable(String),
    source_org_slug        Nullable(String),
    source_whitelabel_slug Nullable(String),
    updated_at             DateTime64(6, 'UTC'),
    version                UInt64
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (source, source_pixel_id);

-- Declarative registry for current and future HEM-to-email sources. The
-- enrichment process validates identifiers and table metadata before using a
-- row. A source can be registered without changing the result-table contract.
CREATE TABLE IF NOT EXISTS pixel.identity_hem_email_sources_v1
(
    source_name       String,
    source_role       Enum8('primary' = 1, 'supplement' = 2, 'fallback' = 3),
    priority          UInt16,
    enabled           UInt8,
    database_name     String,
    table_name        String,
    hash_type         Enum8('sha256' = 1, 'md5' = 2),
    hash_encoding     Enum8('lower_hex' = 1, 'binary' = 2),
    hash_column       String,
    email_column      String,
    hash_key_column   Nullable(String),
    hash_key_function Nullable(String),
    updated_at        DateTime64(6, 'UTC'),
    version           UInt64,

    CONSTRAINT valid_source_identifiers CHECK
        match(database_name, '^[A-Za-z_][A-Za-z0-9_]*$')
        AND match(table_name, '^[A-Za-z_][A-Za-z0-9_]*$')
        AND match(hash_column, '^[A-Za-z_][A-Za-z0-9_]*$')
        AND match(email_column, '^[A-Za-z_][A-Za-z0-9_]*$')
        AND (hash_key_column IS NULL OR match(hash_key_column, '^[A-Za-z_][A-Za-z0-9_]*$')),

    CONSTRAINT valid_hash_key_function CHECK
        hash_key_function IS NULL OR hash_key_function = 'cityHash64'
)
ENGINE = ReplacingMergeTree(version)
ORDER BY source_name;

INSERT INTO pixel.identity_hem_email_sources_v1
SELECT
    'elixir_serving_current', 'primary', 10, 1,
    'default', 'elixir_profile_serving_current',
    'sha256', 'lower_hex', 'hem', 'email',
    toNullable('hem_hash'), toNullable('cityHash64'),
    now64(6), toUInt64(toUnixTimestamp64Micro(now64(6)))
WHERE NOT EXISTS
(
    SELECT 1
    FROM pixel.identity_hem_email_sources_v1 FINAL
    WHERE source_name = 'elixir_serving_current'
);

INSERT INTO pixel.identity_hem_email_sources_v1
SELECT
    'elixir_flat', 'supplement', 20, 1,
    'Production_Tables', 'elixir_flat',
    'sha256', 'lower_hex', 'sha256_lc_hem', 'email',
    CAST(NULL, 'Nullable(String)'), CAST(NULL, 'Nullable(String)'),
    now64(6), toUInt64(toUnixTimestamp64Micro(now64(6)))
WHERE NOT EXISTS
(
    SELECT 1
    FROM pixel.identity_hem_email_sources_v1 FINAL
    WHERE source_name = 'elixir_flat'
);
