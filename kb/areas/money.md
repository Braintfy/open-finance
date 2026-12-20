---
id: money
title: Unit economics, ledger and metrics
read_when: Costs, inventory, taxes, prices and money
owns: ["src/lib/metrics/**","src/lib/stock/**","src/lib/unit-economics/**","src/app/api/stock/**","src/app/api/unit-economics/**","src/app/app/warehouse/**","src/app/app/unit-economics/**","src/components/stock/**","src/components/unit-economics/**","src/lib/blocks/catalog/unit-*","src/lib/blocks/catalog/stock-*","src/lib/db/schema/stock*.ts","src/lib/db/schema/metrics.ts","src/lib/db/schema/unit-*.ts","scripts/test-metrics-*.ts","scripts/test-stock-*.ts","scripts/test-unit-*.ts"]
sources: [".cursor/rules/unit-economics.mdc","docs/UNIT_ECONOMICS_TABS.md","src/lib/stock/posting.ts","src/lib/metrics/lines.ts"]
guides: ["finance"]
tests: ["metrics-*","stock-*","unit-*","my-store-*","yandex-*","ozon-sales","ozon-perf-expense","ozon-finance-reports","analytics-products","analytics-overview"]
tags: ["stock","warehouse","inventory","unit-economics","finance","yandex","taxes","metrics","склад","цены","себестоимость","метрики","остатки","юнит","экономика"]
updated: 2026-12-20
---
<!-- // PURPOSE: Unit economics, ledger and metrics. -->
# Unit economics, ledger and metrics

Follow [finance checks](../runbooks/finance.md). Reconcile per-unit and per-line values.
Respect currency, VAT, rounding and return dates. Keep store bindings tenant-scoped.
The warehouse ledger and the initial WB FBS count are separate workflows. For a WB write,
use the [transfer](../runbooks/transfer.md) checks and obtain a separate seller decision.
The design docs are baselines. Check the actual contracts before assuming that a proposed feature exists.
