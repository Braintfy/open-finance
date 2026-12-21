---
id: finance
title: Metrics, stock and unit economics
read_when: Changing a formula, tariff, stock posting or cost basis
owns: []
sources: ["src/lib/metrics/lines.ts","src/lib/metrics/formulas.ts","src/lib/stock/costing.ts","src/lib/stock/doc-plan.ts","src/lib/unit-economics/types.ts",".cursor/rules/unit-economics.mdc","docs/METRICS_LAYER_DESIGN.md","docs/STOCK_MODULE_DESIGN.md"]
updated: 2026-12-21
---
<!-- // PURPOSE: Keep units, dates and totals consistent from source rows to visible figures. -->

# Financial calculations

Begin with a failing synthetic example and a hand-calculated expectation. Specify tenant, store, SKU, quantity, effective date, sign, rounding point and unit. Trace one sale and one return through source, calculation, display, export and drill-down. Isolate storage changes with [DB checks](db.md).

## Metrics

1. Read [metric design](../../docs/METRICS_LAYER_DESIGN.md). Under `src/lib/metrics/` check `lines.ts` codes and inclusion sets, `formulas.ts`, `period.ts`, allocation and link resolution. Check `ozon-sales.ts` and `ozon-sales-query.ts` for [Ozon](ozon.md) inputs.
2. Use signed integer kopecks for monetary totals. Distinguish per-unit prices from line amounts, settlement dates from order dates and missing reports from zero sales. Choose one source per account and day. Reconcile both return directions and fee components.
3. Keep unknown cost incomplete. Distinguish it from an undefined ratio with complete inputs. Aggregate before pagination. Derive ratios from totals. Verify tax changes in `tax.ts` and `tax-profile.ts` against both calculators.
4. Run `python -X utf8 tools/run_tests.py metrics-formulas` and repeat for affected suites such as `metrics-lines`, `metrics-allocate`, `metrics-period`, `metrics-resolve-link`, `metrics-tax`, `metrics-tax-profile` and `ozon-sales`.

## Stock

1. Read [stock design](../../docs/STOCK_MODULE_DESIGN.md) sections 1, 3 and 4. In `src/lib/stock/` share `money.ts` between preview and posting. Check `doc-plan.ts` location authority and paired movements, `posting.ts` atomicity, `replay-plan.ts` ordering and `writeback.ts` manual cost protection.
2. Keep pool value as a sum in `costing.ts`. Consume a proportional share and exhaust residual value on the last unit. Test partial receipts, transfers, reversals, replay, duplicate imports and missing links.
3. Run `python -X utf8 tools/run_tests.py stock-costing` and relevant `stock-cost-series`, `stock-doc-plan`, `stock-money`, `stock-replay` and `stock-sales-import` cases.

## Ozon ledger and sales cost

1. Follow [Ozon](ozon.md) and trace `cost-editor` → `cost-catalog` → `ozon-plan` → `ozon-operations` → `ozon-posting` under `src/lib/stock/`. Resolve by tenant, account, SKU and effective day. Verify one primary offer, components shared across kits, free versus missing prices, a price on a depleted day and mixed VAT. Changing today's recipe must preserve booked sales.
2. Require every component's first positive own opening or purchase. Include that day. Check shortages before booking a whole kit and replay in transaction. Keep FBO and own stock separate, exclude the FBS mirror. Check both directions of a transfer. For a selected expiry batch revalidate quantity and loss under the ledger lock.
3. Reconcile financial reversal, financial refund, physical receipt and later resale independently. Restore original component quantities, lots and proportional value. Test conflicts, concurrent retries, changed prices, version collisions, missing receipt evidence and partial refunds across months. Check quarter and midnight boundaries in Moscow.
4. Trace `cost-of-sales.ts` into `settlement-query.ts`, product table, XLSX, linked fields, unit economics and My Store. Block incomplete sums. Result after goods requires reconciled documents, gross cost, no estimates and no outstanding FBS returns. Check units, RUB/kopecks, stale writes and protected manual choices.
5. Run `python -X utf8 tools/run_tests.py stock-ozon stock-replay stock-sales-import analytics-products analytics-period source-binding`. On an isolated disposable PostgreSQL with the migrated schema, Moscow time and loopback `DATABASE_URL` for `openfinance_warehouse_test`, run `pnpm exec tsx scripts/check-stock-ozon-db.ts --local-test`. It writes two synthetic tenants. Test browser permissions and money pagination across 100 rows with equal timestamps. Never run it against the Mac.
6. Verify `cost-window.ts` against the applied interval, tenant and shop in the warehouse, settlement, gap list and analytics. Exercise a refund-only month, a dated recipe change, a cross-tab price update and mixed VAT in XLSX. Verify `stock-reservations.ts` against partial receipts before a later booked sale. Keep counts with no difference as lines only. Quarantine imports through the last own count and absent receipts in the refreshed interval.

7. For disputed FBS returns compare original raw posting quantities, accrued sales, refunds, actual seller receipts and posted documents within one shop. Test partial non-buyout before a late refund, utilization before/after the first balance, missing terminal evidence and an older sibling receipt. Run `pnpm exec tsx scripts/check-stock-cases-db.ts --local-test` on the same disposable database. Verify the filtered review and automatic tab at all three widths.

## Website availability

1. Follow [Restoremind stock](../../docs/RESTOREMIND_STOCK.md) from the inventory-host projection through the pinned Mac pull and local mapping. Confirm exact FBS offer, warehouse and SKU in the correct shop. Never sum channels, subtract holds twice or infer missing as zero.
2. Run `python -B -X utf8 tools/run_tests.py site-stock`, the projection unit tests and the disposable database checks in that guide. Verify stale observations, older snapshots, reactivation and a delayed result after pause. A website stock link must never post a stock document.

## Unit economics

1. Follow [calculator rules](../../.cursor/rules/unit-economics.mdc). In `src/lib/unit-economics/` add a dated tariff pack and freeze prior versions. Verify source date and reference examples. Update engine, version, migration, FBS selectors and UI labels together. Grep old imports and check discount signs.
2. Check `types.ts`, platform `calculate.ts`, `bindings.ts`, `my-store-compute.ts` and [block publishers](block.md) where applicable. Exercise buyout, returns, VAT, zero denominators and legacy saved configurations.
3. Run `python -X utf8 tools/run_tests.py unit-economics` and `yandex-calc`, plus `decimal-resolution` and `my-store-compute` for table changes.

Finish [testing](../workflow/testing.md), [UI](../workflow/ui.md) and [pitfalls](../workflow/pitfalls.md) before [release](release.md).
