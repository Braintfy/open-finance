---
name: of-db-migrate
version: 1.0.0
description: |
  Diagnose Postgres and Drizzle journal drift safely and identify the approval and backup gates for a Mac migration.
  TRIGGER when: user says «накати миграции», «db:migrate падает», «already exists при миграции», «журнал миграций разъехался», or a finished schema change needs to reach a database.
  DO NOT TRIGGER when: designing the schema itself (use `of-db-change`) or doing a full production deploy (use `of-deploy-mac` and the release runbook).
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Diagnose migration state

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md),
[database checks](../../../kb/runbooks/db.md) and [Mac release](../../../kb/runbooks/release.md).
Use [schema preparation](../of-db-change/SKILL.md) for generation. Never push a schema
directly, mix migration modes or apply migrations automatically.

## Offline

Run `python -X utf8 tools/kb.py check`. Review the ordered entries in
`drizzle/meta/_journal.json`, their numbered SQL files and snapshot parents.
Identify coupled steps, data fixes, locks and destructive operations. A mirror in
`drizzle/init/` cannot substitute for a missing journal entry.

## Authorized read-only inspection

Confirm the intended host and database first. For Mac health, start with the
[status helper](../../../deploy/macos/status.sh). It compares the count and latest
timestamp and hash. For deeper diagnosis use an existing authenticated, verified
connection with psql options `-X -w -v ON_ERROR_STOP=1`. Never interpolate credentials,
load private environment files or print connection details. Run only metadata queries.

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '1s';
SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS has_journal,
       count(*) AS public_tables
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE';
ROLLBACK;
```

If the journal is missing or inaccessible, stop and investigate. Otherwise compare privately.

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '1s';
SELECT count(*) AS applied, count(DISTINCT created_at) AS distinct_timestamps
FROM drizzle.__drizzle_migrations;
SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at, id;
SELECT tablename, indexname FROM pg_catalog.pg_indexes
WHERE schemaname = 'public' ORDER BY tablename, indexname;
ROLLBACK;
```

Match each applied entry to the corresponding journal prefix. Compare `created_at` to
`when` in milliseconds and `hash` to SHA-256 of the exact release SQL bytes. Check line
endings and previous SQL edits. Verify affected columns, constraints and index names
against pending operations. Equal counts alone cannot establish compatibility.
Stop on unexplained drift, duplicate timestamps or existing objects ahead of history.
Never insert baseline rows, rename indexes or rewrite applied SQL as a diagnostic.

## Approval boundary

Exit 3 from the standard deploy signals pending migrations. Stop for explicit owner
authorization of the exact migration set. Verify the reviewed release tip, a complete
backup and independent copy, manifest hashes and archive listing per the
[Mac procedure](../../../kb/runbooks/release.md). Also [decode the complete archive](../../../kb/workflow/pitfalls.md)
to a null sink without a database target. Respect active sync and deployment locks.
Only the authorized lead uses `bash deploy/macos/deploy.sh --migrate` on the Mac.
Check its new backup, indexes, journal tip, API health and changed behavior afterward.

Report safe counts, pending tags, verification results and unresolved drift. A repair or
restore requires a separate owner decision. Never disclose database rows or raw logs.
