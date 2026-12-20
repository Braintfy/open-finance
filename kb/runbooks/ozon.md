---
id: ozon
title: Ozon sync and analytics
read_when: Changing an Ozon endpoint, sync stage or analytics column
owns: []
sources: ["src/lib/marketplaces/types.ts","src/lib/marketplaces/ozon/endpoints.ts","src/lib/marketplaces/ozon/sync/full.ts","src/lib/marketplaces/ozon/product-analytics.ts","src/components/marketplaces/ozon-sync-dialog.tsx","scripts/sync-ozon-daily.ts",".cursor/rules/marketplaces.mdc","docs/OZON_PROFIT_PLAN.md","src/components/marketplaces/ozon-sync-stages.ts","src/lib/marketplaces/ozon/settlement-query.ts","src/lib/metrics/ozon-sales.ts","tools/test_mac_sync.py"]
updated: 2026-12-20
---
<!-- // PURPOSE: Change a sync stage or metric without losing pages, settings or financial meaning. -->

# Ozon sync and analytics

Read [marketplace rules](../../.cursor/rules/marketplaces.mdc). For catalog migration see [transfer](transfer.md). Use synthetic samples and verify changed upstream contracts with current official documentation.

## API or sync stage

1. Grep `fbsWarehouseStocks` and `perfExpenseDaily`. In `src/lib/marketplaces/ozon/` check Seller `types.ts`, `endpoints.ts` and `OZON_API_VERSION_MAP` or `performance/endpoints.ts`. Validate critical responses strictly. Preserve seller throttling, timeouts and bounded retries for reads. Keep permanent errors visible.
2. Update `src/lib/db/schema/marketplaces.ts` settings and job kinds. Use [DB steps](db.md) for storage changes. In `src/lib/marketplaces/types.ts` update `OZON_FULL_STAGES`, `DEFAULT_OZON_SYNC_SETTINGS` and `OzonSyncSettingsSchema`. Preserve history via `OZON_LEGACY_STAGES`. Add the stage in `ozon/sync/` and register in `sync/full.ts` under `STAGE_RUNNERS` and, if applicable, `PERF_STAGES`.
3. Check `src/app/api/marketplaces/accounts/[id]/sync/route.ts`, active jobs and `scripts/sync-ozon-daily.ts`. Check tenant and platform before decryption. Exclude `transferOnly` accounts from sync. Bound queues and polling. Report per-stage failures, including background exceptions. Check the Mac timer and log caps when changing scheduled work. Test job admission with a disposable Moscow-time PostgreSQL session. Set created_at and updated_at from the same UTC instant. Check a fresh heartbeat and an expired pending job. Compare updated_at in both the CLI and the admission lock.
4. Update stage labels, hints, groups, date and Performance flags once in `src/components/marketplaces/ozon-sync-stages.ts`. Verify the dialog, settings, progress, daily CLI and `test-ozon-sync-presets` against `OZON_FULL_STAGES`. Keep manual choices separate from daily settings.
5. Use Moscow calendar boundaries. Continue through a full last page or cursor, fail on repeated cursors or exhausted limits. Replace verified windows atomically. Reject empty account or tenant selectors. Check article ownership on conflict. Preserve earlier-stage fields and manual costs. A partial sync must not advance successful coverage. Test full, partial, empty, interrupted and repeated runs.

## Physical FBS receipts

1. Check the [stock procedure](finance.md) before changing the accrual hook. Keep receipt requests outside transactions. `receipt-plan.ts` reads `/v1/returns/list` in bounded 28-day windows and validates identities, quantities, cursors and timestamps. `ozon-evidence.ts` marks coverage stale before refresh. Incomplete refresh must disable automatic receipts even after a previous success today.
2. Start with 35 days or earlier own stock, capped at 400 days. Re-read the overlap. Keep one current status per tenant, account and return. Distinguish `ReceivedBySeller` from money refunds, cancellations, transit and return to Ozon. Reconcile again after a stock change and verify the review queue, pagination and automatic document protection.
3. Do not send stock updates to Ozon. Test the hook with `stock-ozon` and the disposable DB before release.

## Monthly documents and Performance

1. Verify the number list and both CSV exports against the current Seller API. Check file origins, queue identity, paging, status, date coverage, currency, SKU, posting and month totals. Never log links or report contents. Check download UUID and size after decoding. A bad cached CSV or balance conflict gets one new export pair. A timeout preserves the queue. Validate the balance independently. A permission failure cannot downgrade prior evidence.
2. Read `sync/realization.ts`, `realization-batch.ts`, `realization-replay.ts` and `settlement-query.ts`. Store both views in `ozon_realization`. Check revision, tenant, store and running job inside replacement transactions. Replay the same pair, truncated input, a one-kopeck change, a concurrent writer and a failed refresh with old data retained. Automatic checks cover this month and two previous months. Historical corrections need an explicit range.
3. Use buyer `sale_price` per position. Reverse signed sales when Ozon cancels delivery, including across dates. Never add delivery details to their subtotal. Compare movements and signed fees with every balance category, including reversals, credits, service discounts, unknowns and separate payouts. Require full evidence before confirming.
4. Confirm the Performance daily cash and bonus split. Check SKU detail, CPO search and recommendations, corrections without SKU and same-period history reuse. Ad-attributed sales have a separate denominator. Check the previous calendar month and the current month through yesterday. Never submit real seller writes.
5. Run `ozon-finance-reports`, `ozon-sales`, `ozon-job`, `analytics-perf-sync` and `python -B -X utf8 tools/test_mac_sync.py`. A full live daily refresh is a separate authorized data operation. Use the [Mac runbook](release.md) and its existing timer only, review stages privately, then re-run the reconciliation.

## Analytics column

1. Follow the [column skill](../../.claude/skills/of-ozon-column/SKILL.md) and [methodology](../../docs/OZON_PROFIT_PLAN.md). Change `product-analytics.ts` and bump `OZON_ANALYTICS_CACHE_VERSION` in `analytics-cache.ts` for changed row semantics.
2. Update `src/lib/blocks/catalog/unit-ozon-analytics-types.ts` defaults and keys, `src/components/unit-economics/ozon-analytics-table.tsx` definitions, values and totals, `ozon-analytics-settings-form.tsx` groups and `scripts/test-ozon-analytics.ts` fixtures. Verify export and [block](block.md) publisher parity.
3. Check `src/lib/unit-economics/ozon-to-my-store.ts` mapping and extraction plus `scripts/test-ozon-import-mapping.ts`. Reconcile units, returns and aggregate ratios with [finance](finance.md).

Run `python -X utf8 tools/run_tests.py ozon-analytics` and repeat for affected suites such as `ozon-import-mapping`, `ozon-sync-incremental`, `ozon-last-sync` and `ozon-upsert`. Use offline flags and exclusions in [testing](../workflow/testing.md). Check [UI](../workflow/ui.md), [pitfalls](../workflow/pitfalls.md) and [release](release.md).
