---
name: of-verify
version: 1.0.0
description: |
  Verify Open Finance changes with isolated builds, offline checks and relevant browser or tenant evidence.
  TRIGGER when: user says «проверь», «верификация», «прогони проверку», after any non-trivial code change in this repo, or as the verify step of a feature workflow.
  DO NOT TRIGGER when: only docs/markdown changed, or verification already ran on the current working tree state.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Verify a change

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and
[testing](../../../kb/workflow/testing.md). Identify affected paths and follow their runbooks.

1. Compare the same [offline selection](../of-run-tests/SKILL.md) before and after the change.
   For significant code changes, check [disk space](../../../kb/workflow/disk.md), then run
   `pnpm typecheck`, `pnpm lint` and `pnpm build` in isolation. Record each exit status.
   Investigate missing exports and route failures in a fresh isolated cache. Preserve shared
   build directories, running sessions and permissions.
2. Check changed text sources for literal NUL bytes using a byte reader on explicit reviewed
   paths. Investigate unexpected binary diffs even if the build passed. Do not scan private files.
3. For data access, verify another tenant is denied. `pnpm check:tenant-isolation` creates and
   deletes fixtures. Only run it against a confirmed disposable test database under the
   [database checklist](../../../kb/runbooks/db.md). Report unavailable coverage and block
   release on isolation failure.
4. For Ozon amounts, reconcile the table, KPI, ABC and graph on the same closed period.
   Include quantity, a later return, an empty window and a second synthetic store.
   Check all visible changes in a [real browser](../../../kb/workflow/ui.md).
   Use [Mac checks](../../../kb/runbooks/release.md) only within authorized server work.

Run `python -X utf8 tools/kb.py check`. Report passed, failed and unverified checks separately.
Include retries and regression evidence. Omit raw logs, credentials and seller data.
