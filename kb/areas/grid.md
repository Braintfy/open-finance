---
id: grid
title: BlockGrid, boards and sheets
read_when: Block settings, periods and linked data
owns: ["src/lib/blocks/**","src/components/blocks/**","src/lib/boards/**","src/lib/cashflow/**","src/lib/currency/**","src/app/app/boards/**","src/app/app/cashflow/**","src/app/api/blocks/**","src/app/api/boards/**","src/app/api/cashflow/**","src/app/api/currency/**","scripts/test-block*.ts","scripts/test-sheet-*.ts"]
sources: [".cursor/rules/blocks.mdc","src/lib/blocks/registry.ts","src/app/api/blocks/sources/route.ts","docs/PAGE_PERIODS.md","docs/CUSTOM_DATA_BLOCK.md","docs/CASHFLOW_BLOCKS.md","docs/KPI_GRID.md"]
guides: ["block","ui"]
tests: ["analytics-period","analytics-formulas","block*","cashflow-*","custom-*","decimal-*","fill-*","formula-*","kpi-*","page-period-*","period-*","sheet-*","source-*","virtual-*"]
tags: ["blocks","grid","sheet","kpi","cashflow","fieldsForBlock","period","charts","блоки","блок","показатели","таблица","период"]
updated: 2026-12-21
---
<!-- // PURPOSE: BlockGrid, boards and sheets. -->
# BlockGrid, boards and sheets

Start with [block registration](../runbooks/block.md). Separate stored configuration,
transient UI and published data. Keep hooks unconditional. Send icon names and plain serializable
data across the server boundary. Persist user choices with onConfigChange.
Amounts published with __money are in kopecks. Rates and percentages use their own units.
Missing block-level precision inherits global settings. Use the period resolver for server-side queries.
Check cross-page source links, pinning and workspace changes after any layout update.

Ozon periods are scoped to tenant, workspace and page. Preserve explicit layout pins and formulas.
Check both local and cross-page links, including missing data, ratios and XLSX. See [periods](../../docs/PAGE_PERIODS.md).

Keep layout validation, JSON import and dependency controls aligned with `layout-input.ts`.
Persist explicit workspace and hidden sections. Round-trip UUID-pair cell fields and old expressions.
Test arithmetic with production CSP and a reload. Keep local and server units consistent.
