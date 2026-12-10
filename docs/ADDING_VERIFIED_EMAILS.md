# Adding more verified hash-to-email pairs

Use this when new `hash:email` pairs arrive (for example newly cracked HEMs) and
should be used to identify visitors. It needs no deployment, restart or replay.

## Input

One file per hash type, one `hash:email` pair per line, MD5 or SHA-256 of the
email, in the same format as `exports/crack/md5.potfile` and `sha256.potfile`.
Keep these files private: they are excluded from Git and must not be printed or logged.

## Import

From the project root:

```sh
python3 scripts/import_email_potfiles.py <md5 file> <sha256 file>
```

The importer:

- stops with an error if any line's hash is not the hash of the bytes next to it;
- skips values that are not a plausible email (it prints how many passed);
- lowercases and trims each email and indexes the MD5 and SHA-256 of that
  normalized form, so a pair cracked from one hash type also matches the other;
- inserts only emails not already indexed (rerunning on a grown file is safe);
- reads every email back from both lookup indexes and fails if any is missing;
- prints aggregate counts only.

It currently requires both file arguments; pass an empty file for a hash type you do not have.

## What happens afterwards

- New visits carrying those hashes resolve immediately. The resolver's fallback
  sources `verified_email_md5_v1` and `verified_email_sha256_v1` read the indexes.
- Earlier anonymous visits are retried by the daily 03:17 UTC sweep and convert
  within a day. Do not start a second resolver or a manual replay for this.
- Each conversion is published to the change feed as a real `not_found` to
  `success` change.

## Limits

- The result is an email-only identification (no `profile_pid_all`). A full
  profile needs the person to exist in the primary profile sources.
- If two sources give different emails for one hash, the result is an
  `ambiguous_fallback_hash` error and no email is chosen.
- A batch that converts hundreds of thousands of results at once raises the
  `identity_publication_surge` alert for about a day. Tell the feed consumer first.
- Data in another shape (for example full profile records) does not belong in
  this importer; decide its source and registry entry separately.

## Checking the effect

Count unique HEMs that never resolved, before and after the next sweep:

```sql
SELECT countIf(NOT ok) AS anonymous, count() AS unique_hems FROM (
  SELECT input_hash, max(status = 'success') AS ok
  FROM pixel.identity_results_v1 FINAL WHERE source = 'rktad'
  GROUP BY input_hash_type, input_hash);
```

Baseline on 2026-12-08 22:55 UTC: 520,279 anonymous of 3,227,987 unique HEMs
(341,559 MD5, 178,720 SHA-256).

## History

- 2026-12-07: first import, 2,818 new emails.
- 2026-12-08: files had grown; 874 new emails, 3,703 in total. At import time
  1,246 anonymous hashes (9,464 results) matched them.
- 2026-12-09 13:17-13:20 UTC: `exports/anonymous-hems/{md5,sha256}.potfile` (cracked
  from the exported never-resolved HEMs; 49,744 and 24,020 rows). 51,729 distinct
  eligible emails, 902 already indexed, 50,827 inserted, all read back from both
  indexes. At import time 73,504 anonymous hashes (286,894 results) matched them.
- 2026-12-09 19:54-20:08 UTC: two runs. `exports/no-identity-hems-20261209/{md5,sha256}.potfile`
  (32,759 and 14,482 rows): 32,610 emails, 471 already indexed, 32,139 inserted; 46,974
  anonymous hashes (154,371 results) matched. `exports/adhoc-2026-12-09/sha256.potfile`
  (184,992 rows, run with an empty MD5 file): 184,991 emails, 139,646 already indexed,
  45,345 inserted; 14,603 anonymous hashes (68,575 results) matched. The two matched sets
  may overlap.

Record each further import in `docs/HANDOFF.md`. Upload the source files to the
private B2 bucket under `identity/imports/potfiles/<file-sha256>/<filename>` as
was done for the first import; the December 8 versions and the December 9 files have not been uploaded.
