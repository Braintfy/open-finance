---
id: harness
title: Maintain the knowledge base
read_when: Edit instructions, docs status, test routing or hooks
owns: ["tools/*.py","scripts/*.sh","scripts/*.ts",".claude/**",".cursor/rules/**"]
sources: ["tools/kb.py","tools/test_kb.py","kb/docs-status.json",".claude/README.md"]
guides: ["testing"]
tags: ["kb","docs","documentation","harness","обвязка","инструкция"]
updated: 2026-12-20
---
<!-- // PURPOSE: Maintain the knowledge base. -->
# Maintain the knowledge base

- AGENTS.md is the shared entry. Keep it ≤4 KB. CLAUDE.md imports it. The Cursor entry points to it.
  Update the original domain rule, then check all its dependants. No duplicated bootstrap in agents.
- Keep one topic per card under kb/areas, kb/runbooks or kb/workflow. Frontmatter is one key per line.
  Required: id equal to stem, title, read_when, owns and sources as JSON arrays, updated as ISO date.
  Optional: guides (card IDs), tags and tests (offline name patterns). Use exact source paths and slash
  globs. Every source module must have an owner. Avoid a catch-all src glob. Include registries and checks.
- Check `python -X utf8 tools/kb.py where /app/marketplaces/transfer` and `tests <path>`.
  `index` builds the short map. Classify new documents in kb/docs-status.json then run `docs-index`.
  Add a brief JSON receipt under kb/receipts with date, release, summary, checks, rollback.
  Run `changelog`. Use `check` to detect drift, invalid names, age and broken links.
- For skills, link to the shortest relevant runbook. For the edit hint, use the domain globs from
  .cursor/rules directly. Verify it emits no raw path or input. Keep the scout read-only.
- Run `bash scripts/install-hooks.sh --check` and `python -B -X utf8 tools/check_staged.py`.
  On Windows use the bash from the Git installation. WSL cannot resolve a Windows worktree pointer.
  Both are manual checks. Leave existing hooks unchanged.
- Keep facts and procedures here. Personal memory stays outside Git for dated preferences and
  decisions, why they matter and how to apply them, with pointers. No credentials or account details.
- Check [the harness suite](testing.md) and try three real questions with a fresh reader in ≤3 reads.
