---
id: db
title: Schema and migration checklist
read_when: Changing tables, queries or Drizzle history
owns: []
sources: [".cursor/rules/drizzle.mdc","docs/TENANT_SCOPING.md","drizzle/meta/_journal.json","src/lib/db/schema/index.ts","deploy/macos/deploy.sh",".claude/skills/of-db-migrate/SKILL.md"]
tags: ["schema","journal","indexes","drizzle"]
updated: 2026-12-20
---
<!-- // PURPOSE: Schema and migration checklist. -->
# Schema and migration checklist

1. Read [Drizzle rules](../../.cursor/rules/drizzle.mdc) and [scoping](../../docs/TENANT_SCOPING.md).
   Locate the active DB and the current journal. Never mix db:push and migrations. The Windows copy
   is older and must never replace the Mac database. Use disposable test data.
2. Keep new schemas flat in `src/lib/db/schema`. Register in `index.ts`. Define tenant ownership,
   foreign keys, workspace or user scoping where needed, conflict indexes and deletion semantics.
   Scope every read and write, including batch jobs, inside the tenant. Require owner consent for deletion.
3. Run `pnpm db:generate`. Inspect the generated SQL, snapshot parent and journal together. Include an
   idempotent `drizzle/init/NN-*.sql` mirror for schema additions. List every destructive operation,
   dependencies, locks and any coupled data fix. Never run application migrations automatically.
4. Run `python -X utf8 tools/kb.py check` for journal order and file parity. Compare target count,
   timestamps, hashes and objects before proposing deployment. Resolve unexplained drift first.
   Past incident: the original 0016 omitted accrual_id and its index. Both exist on the Mac.
   Never amend live history to hide a checksum discrepancy. Use the [diagnostics](../../.claude/skills/of-db-migrate/SKILL.md).
5. Verify migration → mirror → mirror on isolated fixtures where applicable. Check indexes, FKs,
   row counts and required extensions. Execute `pnpm check:tenant-isolation` only on a confirmed
   disposable test DB. It creates and deletes fixtures. Check concurrent access and failure paths.
6. For approved Mac work follow [release](release.md). Verify a full archive first. Confirm the exact
   delta, journal tip and API after deployment. Never execute a restore or baseline repair under a deploy approval.
   Update ownership, scoping and release documentation.
