---
id: sellers
title: Ozon integrations and sync
read_when: Seller, Performance and analytics pipelines
owns: ["src/lib/marketplaces/**","src/components/marketplaces/**","src/app/api/marketplaces/**","src/app/app/marketplaces/ozon/**","src/app/app/settings/integrations/**","src/components/integrations/**","src/components/unit-economics/ozon-*","src/lib/db/schema/marketplaces.ts","src/lib/db/schema/ozon-*.ts","scripts/*ozon*.ts","scripts/test-analytics-*.ts","src/lib/blocks/catalog/unit-ozon-*","src/lib/blocks/analytics-*.ts","src/lib/metrics/ozon-sales*.ts","deploy/ozon-sync/**"]
sources: ["docs/MARKETPLACES_OZON_PERFORMANCE.md",".cursor/rules/marketplaces.mdc","src/lib/marketplaces/ozon/sync/full.ts","scripts/sync-ozon-daily.ts"]
guides: ["ozon"]
tests: ["ozon-*","analytics-*","transfer-credentials","stock-ozon","market-read"]
tags: ["wb","yandex","wildberries","вб","маркет","ozon","seller","performance","ads","analytics","sync","озон","реклама","аналитика","синхронизация","выручка","удержания","удержания озона","сверка озона","сверка удержаний","реализация","отчёты озона","дрр","оплаты","settlement","realization","accruals"]
updated: 2026-12-21
---
<!-- // PURPOSE: Ozon integrations and sync. -->
# Ozon integrations and sync

Use the [sync checklist](../runbooks/ozon.md). Separate Ozon Seller, Performance and WB credentials,
permissions and HTTP clients. Work in Moscow calendar days. Store job timestamps in UTC, including pending jobs. Verify completed windows before replacing rows.
Check account, tenant, stage, pagination, cancellation, retries and sync timestamps. Compare buyer payments before refunds across KPI, chart and products. Reconcile ABC positive groups
with separate negative SKUs. Check net payments and seller settlements independently. Never start a second daily sync from Windows.

A matching test name does not grant network access. The offline runner only accepts its reviewed list.
For card export use [transfer](../runbooks/transfer.md).

Read [settlement rules](../../docs/OZON_PROFIT_PLAN.md) and [ad controls](../../docs/OZON_ADS_GAP.md).
The daily timer rechecks numbered summary and posting reports and the balance. Receipt of funds,
seller accruals and profit have different meanings. Keep real figures and report files out of Git.

For FBS receipts and sale costs use the [warehouse checks](../runbooks/finance.md). Loading accruals also
refreshes physical receipt evidence. A financial refund alone cannot restock a seller shelf.

For WB and Yandex Market read-only credentials see [access](access.md). Test issuer checks with
mocked endpoints. Never use a live key in a test. These connections do not schedule sales imports.
For Performance reuse only the exact campaign, kind and closed period. Check queued UUIDs before
submitting. Test terminal failure, timeouts, embedded CSV newlines and scheduled recovery after review.
