-- The worker can compare one opaque fingerprint without access to system.parts,
-- mutations or other databases' metadata. A change to these profile sources
-- invalidates reuse within the daily slice, including a merge or a restore.
CREATE VIEW IF NOT EXISTS pixel.identity_profile_generation_v1
DEFINER = identity_admin SQL SECURITY DEFINER
AS
WITH
    (SELECT arraySort(groupArray(tuple(database, name, toString(uuid), engine, create_table_query)))
     FROM system.tables
     WHERE (database = 'default' AND name IN ('elixir_profile_serving_current', 'elixir_profile_serving_normalized_hash_build_20260502'))
        OR (database = 'Production_Tables' AND name = 'elixir_flat')) AS definitions,
    (SELECT arraySort(groupArray(tuple(database, table, name, rows, bytes_on_disk,
                                      data_version, hash_of_all_files)))
     FROM system.parts
     WHERE active AND ((database = 'default' AND table = 'elixir_profile_serving_normalized_hash_build_20260502')
                    OR (database = 'Production_Tables' AND table = 'elixir_flat'))) AS parts,
    (SELECT count() FROM system.mutations
     WHERE NOT is_done AND ((database = 'default' AND table = 'elixir_profile_serving_normalized_hash_build_20260502')
                         OR (database = 'Production_Tables' AND table = 'elixir_flat'))) AS mutations,
    (SELECT count() FROM system.merges
     WHERE (database = 'default' AND table = 'elixir_profile_serving_normalized_hash_build_20260502')
        OR (database = 'Production_Tables' AND table = 'elixir_flat')) AS merges
SELECT if(length(definitions) = 3
          AND arrayExists(d -> d.2 = 'elixir_profile_serving_current' AND d.4 = 'View'
              AND endsWith(replaceAll(d.5, '`', ''), ' AS SELECT * FROM default.elixir_profile_serving_normalized_hash_build_20260502'), definitions)
          AND length(arrayDistinct(arrayMap(p -> p.2, parts))) = 2
          AND arrayAll(p -> match(p.7, '^[0-9a-fA-F]{32}$') AND p.7 != repeat('0', 32), parts)
          AND mutations = 0 AND merges = 0,
          lower(hex(SHA256(toString(tuple(definitions, parts))))), '') AS generation;
