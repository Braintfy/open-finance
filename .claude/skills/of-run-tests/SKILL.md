---
name: of-run-tests
version: 1.0.0
description: |
  Run the reviewed Open Finance offline suite or a scoped subset and compare failures with a baseline.
  TRIGGER when: user says «прогони тесты», «smoke», «запусти тесты по X», or after edits to pure modules with offline tests.
  DO NOT TRIGGER when: user explicitly asks for the multi-agent sweep (use Workflow of-test-sweep instead) or for build verification only (use of-verify).
allowed-tools:
  - Bash
  - Read
  - Glob
---

# Run offline checks

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and
[testing](../../../kb/workflow/testing.md). Run from the repository root with local pnpm dependencies.

```sh
python -X utf8 tools/run_tests.py --list
python -X utf8 tools/kb.py tests src/lib/product-transfer/service.ts
python -X utf8 tools/run_tests.py transfer-wb transfer-workflow
```

Substitute the changed path and approved short names. The lead saves a full baseline before
editing and compares it afterward. Use a fresh filename directly under `.local/` if one exists.

```sh
python -X utf8 tools/run_tests.py --save .local/before.json
python -X utf8 tools/run_tests.py --base .local/before.json
```

Check each exit code. A red baseline still fails. Compare failure IDs even in previously
failing scripts. Re-run unexpected failures alone. Report missing inventory, timeouts and
incomplete output. [The sweep](../../workflows/of-test-sweep.js) uses this same runner.

For a new test, inspect imports, network, file and database access. Classify it in
[the runner](../../../tools/run_tests.py) and map it in the relevant KB card.
The runner supplies `--unit` where required. Leave manual and unclassified scripts out of
offline runs. Never execute a directory listing or bypass a failed registry check.
Use synthetic fixtures, a `// PURPOSE:` header, a final `N passed, M failed` line and a
nonzero exit on failure. Keep private content out of diagnostics and snapshots.
