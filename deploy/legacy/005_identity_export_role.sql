CREATE ROLE IF NOT EXISTS rktad_identity_export_role;

-- The host-side identity enrichment process needs only the normalized
-- correlation events. It does not need raw request bodies or unrelated
-- listener tables.
GRANT SELECT ON datasdk.rktad_sync_hit_events TO rktad_identity_export_role;
