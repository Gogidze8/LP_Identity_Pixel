# Backup scope, schedule and local cleanup (December 25, 2026)

Image `identity-pixel/backup:1.2.10-fast`. Owner decision, December 25, 2026.

## Not backed up any more
| Table | Rows | Size |
|---|---|---|
| `Production_Tables.elixir_flat` | 4,444,452,232 | 652 GiB |
| `default.elixir_profile_serving_normalized_hash_build_20260502` | 4,444,452,232 | 460 GiB |
| `NETNEW.md5_to_sha256` | 4,444,452,232 | 199 GiB |

They are static (last written November 10, 2026). Their other copies:
- the same tables, with equal row counts on December 25, in the host ClickHouse on this same server and disk (`/projects`, no redundancy);
- B2 full backup `identity/database/20261111T001425Z/`. **This is the only off-server copy. Never delete it from B2.**

If any of these tables is ever changed or reloaded, its new content is NOT protected until a separate backup is made.

## Still backed up daily
`pixel_identity`, `pixel`, `MERGED`, `crack` and the view `default.elixir_profile_serving_current`.

## Schedule
A new full every `BACKUP_FULL_INTERVAL_DAYS` (7). Each daily backup in between depends directly on that full, never on another daily.
A restore needs two backups at most: the full, then the chosen daily.

## Local cleanup
`BACKUP_LOCAL_PRUNE_ENABLED=1` keeps the latest backup and the full it depends on, and removes older LOCAL snapshots. Before each removal,
every local file must be in the upload manifest and every file and the manifest must be on B2 with the same size and SHA-256. B2 is never deleted from.
Dry run: `docker exec identity-pixel-backup python3 /app/backup.py prune-check` needs the writer lock, so it only runs while the daemon is stopped.
Results: `state/backup/local-prune-last.json` and `retention-audit.jsonl`.

## Full recovery
1. Restore the three people tables from B2 `20261111T001425Z`, or copy them from the host ClickHouse.
2. Restore the latest full and daily backup. The view needs the people tables to answer queries.
3. Continue with `STANDALONE.md`.

Rollback: `migration/backup-scope-20261225/` has the previous `backup.py` and `compose.yaml` (image `1.2.8-primary`).
