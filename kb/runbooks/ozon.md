---
id: ozon
title: Ozon sync and analytics
read_when: Changing an Ozon endpoint, sync stage or analytics column
owns: []
sources: ["src/lib/marketplaces/types.ts","src/lib/marketplaces/ozon/endpoints.ts","src/lib/marketplaces/ozon/sync/full.ts","src/lib/marketplaces/ozon/product-analytics.ts","src/components/marketplaces/ozon-sync-dialog.tsx","scripts/sync-ozon-daily.ts",".cursor/rules/marketplaces.mdc","docs/OZON_PROFIT_PLAN.md"]
updated: 2026-12-20
---
<!-- // PURPOSE: Change a sync stage or metric without losing pages, settings or financial meaning. -->

# Ozon sync and analytics

Read [marketplace rules](../../.cursor/rules/marketplaces.mdc). For catalog migration see [transfer](transfer.md). Use synthetic samples and verify changed upstream contracts with current official documentation.

## API or sync stage

1. Grep `fbsWarehouseStocks` and `perfExpenseDaily`. In `src/lib/marketplaces/ozon/` check Seller `types.ts`, `endpoints.ts` and `OZON_API_VERSION_MAP` or `performance/endpoints.ts`. Validate critical responses strictly. Preserve seller throttling, timeouts and bounded retries for reads. Keep permanent errors visible.
2. Update `src/lib/db/schema/marketplaces.ts` settings and job kinds. Use [DB steps](db.md) for storage changes. In `src/lib/marketplaces/types.ts` update `OZON_FULL_STAGES`, `DEFAULT_OZON_SYNC_SETTINGS` and `OzonSyncSettingsSchema`. Preserve history via `OZON_LEGACY_STAGES`. Add the stage in `ozon/sync/` and register in `sync/full.ts` under `STAGE_RUNNERS` and, if applicable, `PERF_STAGES`.
3. Check `src/app/api/marketplaces/accounts/[id]/sync/route.ts`, active jobs and `scripts/sync-ozon-daily.ts`. Check tenant and platform before decryption. Exclude `transferOnly` accounts from sync. Bound queues and polling. Report per-stage failures, including background exceptions. Check the Mac timer and log caps when changing scheduled work.
4. Update `src/app/app/settings/integrations/integrations-client.tsx` `STAGE_LABELS`, `src/components/marketplaces/ozon-sync-dialog.tsx` stage keys, groups, date and Performance flags, plus `global-sync-indicator.tsx` `STAGE_TITLES`. Verify raw stage names never leak into visible progress.
5. Use Moscow calendar boundaries. Continue through a full last page or cursor, fail on repeated cursors or exhausted limits. Replace verified windows atomically. Preserve earlier-stage fields and manual costs. A partial sync must not advance successful coverage. Test full, partial, empty, interrupted and repeated runs.

## Analytics column

1. Follow the [column skill](../../.claude/skills/of-ozon-column/SKILL.md) and [methodology](../../docs/OZON_PROFIT_PLAN.md). Change `product-analytics.ts` and bump `OZON_ANALYTICS_CACHE_VERSION` in `analytics-cache.ts` for changed row semantics.
2. Update `src/lib/blocks/catalog/unit-ozon-analytics-types.ts` defaults and keys, `src/components/unit-economics/ozon-analytics-table.tsx` definitions, values and totals, `ozon-analytics-settings-form.tsx` groups and `scripts/test-ozon-analytics.ts` fixtures. Verify export and [block](block.md) publisher parity.
3. Check `src/lib/unit-economics/ozon-to-my-store.ts` mapping and extraction plus `scripts/test-ozon-import-mapping.ts`. Reconcile units, returns and aggregate ratios with [finance](finance.md).

Run `python -X utf8 tools/run_tests.py ozon-analytics` and repeat for affected suites such as `ozon-import-mapping`, `ozon-sync-incremental`, `ozon-last-sync` and `ozon-upsert`. Use offline flags and exclusions in [testing](../workflow/testing.md). Check [UI](../workflow/ui.md), [pitfalls](../workflow/pitfalls.md) and [release](release.md).
