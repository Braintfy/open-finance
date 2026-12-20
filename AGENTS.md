# Open Finance · agent entry

Private seller hub on a Mac. Next.js App Router, TypeScript, Drizzle/Postgres.
Treat everything committed as public. Version = first release heading in CHANGELOG.md.

## Start small

Open [the index](kb/INDEX.md) and the matching runbook before work or a how/where answer.
Run `python -X utf8 tools/kb.py where <route|file|word>` for owners, rules and tests.
Use `tests <path>` to select offline checks. Read matched `.cursor/rules/*.mdc` and linked
sources as needed. START and MEMORY are optional references. Fix bad routing with the task.

| Task | First procedure under kb/ |
| --- | --- |
| Page, settings, menu | runbooks/page.md |
| Block, sheet, sources | runbooks/block.md |
| Ozon sync, analytics | runbooks/ozon.md |
| Ozon → WB, permits, FBS | runbooks/transfer.md |
| Cards, reviews, CSV, ZIP | areas/ozon-export.md |
| Stock, pricing, metrics | runbooks/finance.md |
| AI tool or route | runbooks/ai.md |
| SQL, schema, migrations | runbooks/db.md |
| Auth, secrets, tenant | areas/access.md |
| Mac, backups, recovery | runbooks/release.md |
| Tests, review, finish | workflow/testing.md · workflow/finish.md |
| Instructions, guides | workflow/harness.md |

## Boundaries

- Read git status, branch and worktrees. Use an isolated `codex/` branch for parallel work.
  Preserve other sessions, running services and unsaved changes. Briefs in English with card links,
  owner reports in Russian. Review workers' output. Only the lead commits and pushes.
- Never expose secrets, real seller data, dumps, `.env*` or `*.local.md`. See docs/SECURITY.md.
  Use requireTenant/requireTenantRoute, tenant_id in every business query, workspace_id for layouts.
  Authorize writes server-side. AI mutations go through src/lib/ai/tools. Confirm deletion explicitly.
- Mac is production. No automatic migrations. Only an explicit owner decision permits
  `deploy.sh --migrate` with a verified backup. Never db:push on a migrated database.
  Keep diagnostics read-only. Releasing code never authorizes real marketplace writes.
- Use pnpm, noninteractive commands, kebab-case files, explicit imports and PURPOSE headers.
  No Prisma, Vercel AI SDK, deep feature trees or browser alert/confirm/prompt. Use Context7
  for libraries when available. Check current primary docs for vendor contracts.
- [Disk rules](kb/workflow/disk.md) apply. Before heavy work check C: has ≥50 GB free.
  Otherwise stop and report top 10 manifest entries. Record every >200 MB output in
  `.local/cleanup-manifest.jsonl`. Remove only your own disposable entries by verified literal paths.

## Finish

Compare offline checks before/after. Verify affected code with typecheck, lint and build.
For UI use real browsers on phone, tablet and desktop, every control and clean console.
Record regression tests, pitfalls and release notes. Run `python -X utf8 tools/kb.py check`.
Inspect staged paths and diff for secrets. Commit and push verified stages to their branch,
never force or publish another session's work. Deploy only within the approved scope.
