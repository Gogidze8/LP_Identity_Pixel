-- Optional acceleration for one targeted recovery, never a general miss cache.
-- Populate only from complete, acknowledged absence probes of BOTH profile
-- sources, bound to the exact resolver reference/registry/algorithm revision.
-- Empty tables, unknown hashes and revision mismatches use normal graph lookups.
CREATE TABLE IF NOT EXISTS pixel.identity_backfill_graph_misses_20261206
(
    reference_revision FixedString(64),
    sha_bin FixedString(32)
)
ENGINE = ReplacingMergeTree
ORDER BY (reference_revision, sha_bin)
SETTINGS index_granularity = 1024;
