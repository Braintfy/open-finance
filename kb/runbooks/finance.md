---
id: finance
title: Metrics, stock and unit economics
read_when: Changing a formula, tariff, stock posting or cost basis
owns: []
sources: ["src/lib/metrics/lines.ts","src/lib/metrics/formulas.ts","src/lib/stock/costing.ts","src/lib/stock/doc-plan.ts","src/lib/unit-economics/types.ts",".cursor/rules/unit-economics.mdc","docs/METRICS_LAYER_DESIGN.md","docs/STOCK_MODULE_DESIGN.md"]
updated: 2026-12-20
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

## Unit economics

1. Follow [calculator rules](../../.cursor/rules/unit-economics.mdc). In `src/lib/unit-economics/` add a dated tariff pack and freeze prior versions. Verify source date and reference examples. Update engine, version, migration, FBS selectors and UI labels together. Grep old imports and check discount signs.
2. Check `types.ts`, platform `calculate.ts`, `bindings.ts`, `my-store-compute.ts` and [block publishers](block.md) where applicable. Exercise buyout, returns, VAT, zero denominators and legacy saved configurations.
3. Run `python -X utf8 tools/run_tests.py unit-economics` and `yandex-calc`, plus `decimal-resolution` and `my-store-compute` for table changes.

Finish [testing](../workflow/testing.md), [UI](../workflow/ui.md) and [pitfalls](../workflow/pitfalls.md) before [release](release.md).
