---
name: of-ozon-column
version: 1.0.0
description: |
  Add, remove or rename an Ozon analytics column across source rows, saved layouts, exports and imports.
  TRIGGER when: user asks to add/remove/rename a column or metric in Ozon analytics blocks (unit.ozon-analytics and friends).
  DO NOT TRIGGER when: changes to Ozon sync stages or API clients (delegate to of-ozon-dev agent).
allowed-tools:
  - Read
  - Edit
  - Grep
  - Bash
---

# Change an Ozon analytics column

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and
[the analytics column checklist](../../../kb/runbooks/ozon.md#analytics-column).
Follow [marketplace rules](../../../.cursor/rules/marketplaces.mdc) and the
[metric definitions](../../../docs/OZON_PROFIT_PLAN.md).

- Trace the column key through `COLUMN_DEFS`, `getCellValue`, `computeAnalyticsTotals`
  and `COLUMN_GROUPS`. Check saved visibility, ordering and pinning after a rename.
- Compare display, sorting, totals and the XLSX export in `unit-ozon-analytics.tsx`.
  Use a multi-unit sale, a later refund and a missing denominator. Check whether an
  aggregate is meaningful before showing it. Verify cached rows after a schema change.
- Check `OZON_TO_MY_STORE_COLUMN_MAP` and `extractOzonValue` for import parity.
  Run `python -X utf8 tools/run_tests.py ozon-analytics ozon-import-mapping`.
  Follow [testing](../../../kb/workflow/testing.md) and [UI checks](../../../kb/workflow/ui.md).
