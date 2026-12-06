-- Passwords are stored only in secrets/*.env. Provision users with fresh secrets before these grants.
GRANT SELECT ON pixel.identity_results_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_pixel_tenants_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_hem_email_sources_v1 TO pixel_identity_resolver;
GRANT SELECT ON NETNEW.md5_to_sha256 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_verified_md5_lookup_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_verified_sha256_lookup_v1 TO pixel_identity_resolver;
GRANT SELECT ON MERGED.company TO pixel_identity_resolver;
GRANT SELECT ON crack.cracked_final TO pixel_identity_resolver;
GRANT SELECT ON Production_Tables.elixir_flat TO pixel_identity_resolver;
GRANT SELECT ON default.elixir_profile_serving_current TO pixel_identity_resolver;
GRANT INSERT ON pixel.identity_results_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_changes_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_change_commits_v1 TO pixel_identity_resolver;
GRANT SELECT, INSERT ON pixel.identity_resolution_checks_v1 TO pixel_identity_resolver;

GRANT SELECT ON default.elixir_profile_serving_normalized_hash_build_20260502 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_consumer_health_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_lookup_recovery_20261206 TO pixel_identity_resolver;

GRANT SELECT ON pixel.identity_backfill_graph_misses_20261206 TO pixel_identity_resolver;
