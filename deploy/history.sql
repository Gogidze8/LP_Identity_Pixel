-- Local archives replace the pre-split cross-project view dependencies.
CREATE TABLE IF NOT EXISTS pixel_identity.raw_archive AS pixel_identity.raw_requests;
CREATE TABLE IF NOT EXISTS pixel_identity.payloads_archive AS pixel_identity.payloads;
CREATE TABLE IF NOT EXISTS pixel_identity.rktad_sync_hit_events_archive AS pixel_identity.rktad_sync_hit_events;
CREATE VIEW IF NOT EXISTS pixel_identity.raw_history AS SELECT * FROM pixel_identity.raw_archive;
CREATE VIEW IF NOT EXISTS pixel_identity.rktad_sync_hit_events_all AS
    SELECT * FROM pixel_identity.rktad_sync_hit_events
    UNION ALL SELECT * FROM pixel_identity.rktad_sync_hit_events_archive;
CREATE VIEW IF NOT EXISTS pixel_identity.payloads_all AS
    SELECT * FROM pixel_identity.payloads
    UNION ALL SELECT * FROM pixel_identity.payloads_archive;
