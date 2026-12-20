---
name: of-db-change
version: 1.0.0
description: |
  Prepare an Open Finance Drizzle schema change, journal entry, idempotent mirror and verification plan.
  TRIGGER when: user asks for a new table, schema change, new column, index, or embeddings table.
  DO NOT TRIGGER when: query-only changes without schema impact.
allowed-tools:
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - Bash
---

# Prepare a schema change

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and
[the database runbook](../../../kb/runbooks/db.md). Follow [Drizzle rules](../../../.cursor/rules/drizzle.mdc)
and [tenant scoping](../../../docs/TENANT_SCOPING.md).

1. Map the affected schema, query layer, route and consumers. Check tenant predicates, workspace
   constraints, foreign keys, deletion semantics and the exact unique index for each upsert.
2. Register exports in `src/lib/db/schema/index.ts`. Generate files with `pnpm db:generate`.
   Review the SQL, snapshot parent, index names and `drizzle/meta/_journal.json` together.
   Use `python -X utf8 tools/kb.py check` to detect missing entries and ordering drift.
3. Include an idempotent schema mirror in `drizzle/init/`. Check HNSW indexes in
   `drizzle/init/02-vector-indexes.sql` for embeddings. Separate one-off data fixes in
   `drizzle/data/`. Document dependent backfills, lock impact and rollback.
4. Follow [offline testing](../../../kb/workflow/testing.md). Keep database-backed checks
   on disposable fixtures. Record unverified checks and any destructive operation.

Generation does not authorize application. Never apply migrations automatically or push
a schema directly. Use [read-only diagnostics](../of-db-migrate/SKILL.md) before any
[authorized release](../../../kb/runbooks/release.md).
