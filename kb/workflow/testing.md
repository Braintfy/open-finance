---
id: testing
title: Verification and baselines
read_when: Selecting checks and comparing failures
owns: ["scripts/test-*.ts","tools/run_tests.py","tools/test_run_tests.py"]
sources: ["tools/run_tests.py",".claude/skills/of-run-tests/SKILL.md","scripts/check-tenant-isolation.ts"]
tags: ["tests","baseline","проверки","тесты"]
updated: 2026-12-20
---
<!-- // PURPOSE: Verification and baselines. -->
# Verification and baselines

Use Python 3.10+ and pnpm dependencies. Substitute `python3` where needed. Run from repository root.

1. Before editing use `python -X utf8 tools/run_tests.py --save .local/before.json`.
   Afterward use `python -X utf8 tools/run_tests.py --base .local/before.json`.
   Exit status remains nonzero if old failures persist. Compare the same inventory, review changed
   failed assertions within red scripts. Re-run unexpected failures alone.
2. Select by `python -X utf8 tools/kb.py tests src/lib/product-transfer/service.ts` or
   `python -X utf8 tools/run_tests.py transfer-wb transfer-workflow`. Use `--list` for approved names.
   The runner uses separate Node processes, reviewed flags and bounded concurrency. This is not
   an OS sandbox. Audit imports, environment loading, access to files and networks before classifying
   new scripts as OFFLINE or MANUAL. Never run a wildcard loop over scripts.
3. Manual scripts include Ozon reconciliation, warehouse and bank file imports. Run those only when
   the actual task requires the inputs. No live flag, private files or sales mutations in smoke tests.
   `pnpm check:tenant-isolation` writes to the configured database. See [DB](../runbooks/db.md).
4. Run `pnpm typecheck`, `pnpm lint` and `pnpm build` after significant code changes.
   Check [disk](disk.md) first, use isolated caches and synthetic env. Do not remove a shared .next,
   interrupt a user's dev server or copy production credentials. Inspect the actual exit codes.
5. Run `python -B -X utf8 -m unittest discover -s tools -p "test_*.py"` and
   `python -X utf8 tools/kb.py check` for harness changes. Use [UI checks](ui.md) and
   [pitfalls](pitfalls.md). Finish with [handover](finish.md).
