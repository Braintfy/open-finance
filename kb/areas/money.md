---
id: money
title: Unit economics, ledger and metrics
read_when: Costs, inventory, taxes, prices and money
owns: ["src/lib/store-inventory/**","src/components/integrations/site-stock.tsx","scripts/check-site-stock-db.ts","scripts/test-site-stock.ts","scripts/check-stock-cases-db.ts","scripts/sync-site-stock.ts","src/lib/metrics/**","src/lib/stock/**","src/lib/unit-economics/**","src/app/api/stock/**","src/app/api/unit-economics/**","src/app/app/warehouse/**","src/app/app/unit-economics/**","src/components/stock/**","src/components/unit-economics/**","src/lib/blocks/catalog/unit-*","src/lib/blocks/catalog/stock-*","src/lib/db/schema/stock*.ts","src/lib/db/schema/metrics.ts","src/lib/db/schema/unit-*.ts","scripts/test-metrics-*.ts","scripts/test-stock-*.ts","scripts/test-unit-*.ts","scripts/check-stock-ozon-db.ts"]
sources: ["docs/RESTOREMIND_STOCK.md","src/lib/stock/ozon-cases.ts","src/lib/store-inventory/queries.ts",".cursor/rules/unit-economics.mdc","docs/UNIT_ECONOMICS_TABS.md","src/lib/stock/posting.ts","src/lib/metrics/lines.ts","src/lib/stock/ozon-sync.ts","src/lib/stock/cost-of-sales.ts","scripts/check-stock-ozon-db.ts"]
guides: ["finance"]
tests: ["site-stock","metrics-*","stock-*","unit-*","my-store-*","yandex-*","ozon-sales","ozon-perf-expense","ozon-finance-reports","analytics-products","analytics-overview","source-binding","analytics-period"]
tags: ["restoremind","остатки сайтов","спорные возвраты","stock","warehouse","inventory","unit-economics","finance","yandex","taxes","metrics","склад","комплекты","списания","партии","цены","себестоимость","метрики","остатки","юнит","экономика"]
updated: 2026-12-21
---
<!-- // PURPOSE: Unit economics, ledger and metrics. -->
# Unit economics, ledger and metrics

Follow [finance checks](../runbooks/finance.md). Reconcile per-unit and per-line values.
Respect currency, VAT, rounding and return dates. Keep store bindings tenant-scoped.
The warehouse ledger and the initial WB FBS count are separate workflows. For a WB write,
use the [transfer](../runbooks/transfer.md) checks and obtain a separate seller decision.
The design docs are baselines. Check the actual contracts before assuming that a proposed feature exists.

The [seller workflow](../../docs/OZON_PROFIT_PLAN.md) separates dated unit prices, the physical ledger
and the monthly settlement. `cost-editor.ts` writes dated versions, `cost-catalog.ts` reads effective prices
and parts, `ozon-sync.ts` plans warehouse movements, `cost-of-sales.ts` values historical sales and refunds.
Keep cashflow independent. Use the [grid](grid.md) checks for transactions and linked fields.

For [Restoremind stock](../../docs/RESTOREMIND_STOCK.md) the per-tenant pin is operator-only.
The scheduled pull stores one projection and compares it with physical capacity. Confirm links locally.
See `/app/warehouse?tab=ozon&focus=cases` for disputed FBS receipts. Preserve the first decision,
revalidate the latest and check original quantities before treating a refund as a returned sold unit.

For `/app/warehouse?tab=sites` see the comparison checklist in the stock guide. Check unavailable,
expired and explicit zero FBS, storefront SKU conflicts, current recipes and opening links.
Run `site-stock`, `ozon-fbs-stocks-map` and the isolated `check-site-stock-db` test.
