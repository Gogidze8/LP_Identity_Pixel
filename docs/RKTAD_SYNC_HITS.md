> Historical deployment notes. Current operations: [standalone architecture and recovery](STANDALONE.md) and [DEPLOYMENT.txt](../DEPLOYMENT.txt). Older cron, image, database, and cross-project references below are not current instructions.

# Decoded rktad sync hits

**VERSION: v2** · 2026-09-17
CHANGELOG:
- v2: add fortnum.leadpipe.com as an identity alias with the same event feed and correlation
- v1: documented the automatic raw-request decode, `pppid` correlation,
  custom parameters, form emails, provider hashes, backfill, and duplicate
  detection deployed on 2026-09-02

## Purpose

As of migration 009, `fortnum.leadpipe.com` is an additional identity hostname.
Replace only `cdn.rktad.com` in an existing embed; i/u parameters and correlation
semantics are unchanged. Its `/id` posts feed the same sync event table and
host-side identity resolver. The original hostname remains active. IP/form
collector hostnames remain excluded from this feed. Deployment and verification:
[FORTNUM_IDENTITY_DOMAIN.md](FORTNUM_IDENTITY_DOMAIN.md).

`datasdk.rktad_sync_hits` is the query surface for the loader contract:

```text
GET https://cdn.rktad.com/sync/resolve?i=<pixel_uuid>&u=<base64url_json>
```

It exposes one row per decoded `(pixel_id, pppid)` pair. The physical
`datasdk.rktad_sync_hit_events` table is filled automatically from every new
`datasdk.raw_requests` insert by the
`datasdk.rktad_sync_hit_events_from_raw` materialized view. This covers both
the live sink and JSONL catch-up ingest without adding a second listener write
or retry path.

```mermaid
flowchart LR
    Raw[(raw_requests)]
    MV[Incremental materialized view<br/>decode i, u, headers and /id body]
    Events[(rktad_sync_hit_events<br/>physical, replay-safe)]
    Hits[rktad_sync_hits<br/>one row per pixel_id + pppid]

    Raw -->|every inserted block| MV --> Events -->|aggregate loader + /id| Hits
```

## `u` decoding

The decoder:

1. Preserves the original token in `u_raw`.
2. accepts only the base64url alphabet `[A-Za-z0-9_-]`;
3. decodes UTF-8 JSON;
4. requires a flat JSON object whose values are strings;
5. requires a non-empty string `pppid`;
6. promotes `pppid` to its own column; and
7. stores every remaining key/value in `custom_params` as JSON.

Malformed or missing tokens are not dropped. Each remains an individual
loader row with `u_decode_ok=0`, blank `pppid`, and `custom_params='{}'`.

`custom_params` is a ClickHouse JSON string rather than PostgreSQL `jsonb`.
Query it with functions such as:

```sql
SELECT *
FROM datasdk.rktad_sync_hits
WHERE JSONExtractString(custom_params, 'aisdrTrackingId') = 'value';
```

## Query columns

| Column | Meaning |
|---|---|
| `hit_id` | Listener request ID of the first loader GET |
| `received_at` | Time of the first loader GET |
| `pixel_id`, `pixel_id_ok` | Raw `i` and whether it is a canonical UUID |
| `pppid` | Decoded per-page join key |
| `custom_params` | Decoded `u` minus `pppid` |
| `u_raw`, `u_decode_ok` | Replay token and decode status |
| `page_url`, `page_host` | Loader `Referer`, falling back to `/id` page URL |
| `client_ip` | Cloudflare connecting IP |
| `user_agent`, `accept_language` | Browser request metadata |
| `rktad_cookie_id` | Pixel browser ID `b` once a correlated `/id` post arrives |
| `captured_emails` | Distinct normalized plaintext form emails for the hit |
| `resolved_hash_md5` | All distinct MD5 values observed for the hit |
| `resolved_hash_sha256` | All distinct SHA-256 values observed for the hit |
| `resolved_at` | Latest time a correlated hash arrived; this is hash observation, not graph enrichment |
| `loader_request_count` | Distinct loader requests for the pair |
| `identity_post_count` | Distinct correlated `/id` posts |
| `duplicate_pair` | `1` when the same `(pixel_id, pppid)` loaded more than once |

Hash and email columns are arrays because multiple providers or form events
can legitimately produce more than one value for a page load. Reducing them
to one scalar would silently discard data.

The listener currently does not set a separate cookie on `cdn.rktad.com`.
The current visitor key is the first-party `dsb` value created in the customer
page and returned as `b` in `/id`; the table promotes that value into
`rktad_cookie_id` after correlation.

## Queries

Latest hits:

```sql
SELECT *
FROM datasdk.rktad_sync_hits
ORDER BY received_at DESC
LIMIT 20;
```

Join-key lookup:

```sql
SELECT pixel_id, pppid, custom_params, page_url,
       captured_emails, resolved_hash_md5, resolved_hash_sha256
FROM datasdk.rktad_sync_hits
WHERE pppid = 'the-delivr-static_params-intid';
```

Duplicate-contract monitor:

```sql
SELECT pixel_id, pppid, page_host, loader_request_count, received_at
FROM datasdk.rktad_sync_hits
WHERE received_at >= toDateTime64('2026-09-01 21:25:57', 3, 'UTC')
  AND duplicate_pair = 1
ORDER BY loader_request_count DESC;
```

## Deployment and recovery

The DDL lives in `src/schema.sql`. Historical CDN raw traffic was backfilled
on 2026-09-02. Future rows require no cron: insertion into `raw_requests`
triggers the materialized view immediately.

`rktad_sync_hit_events` uses `ReplacingMergeTree` keyed by correlation key,
time, and request ID. A live insert followed by JSONL replay therefore
collapses the identical request without erasing distinct sightings. The
query view also uses distinct request IDs, so results remain correct before
background merges finish.

The raw table and JSONL remain the replayable sources of truth. This derived
table can be rebuilt without modifying either source.

## Verified caveat

The uniqueness promise is not currently absolute. The deployment audit found
869 duplicated `(pixel_id, pppid)` pairs among 211,289 pairs after
2026-09-01 21:25:57 UTC (0.411% at the audit snapshot). Some pairs loaded
many times, so this is upstream loader/guard behavior—not ClickHouse replay
duplication. `duplicate_pair` makes the issue directly monitorable.
