---
id: sellers
title: Ozon integrations and sync
read_when: Seller, Performance and analytics pipelines
owns: ["src/lib/marketplaces/**","src/components/marketplaces/**","src/app/api/marketplaces/**","src/app/app/marketplaces/ozon/**","src/app/app/settings/integrations/**","src/components/integrations/**","src/components/unit-economics/ozon-*","src/lib/db/schema/marketplaces.ts","src/lib/db/schema/ozon-*.ts","scripts/*ozon*.ts","deploy/ozon-sync/**"]
sources: ["docs/MARKETPLACES_OZON_PERFORMANCE.md",".cursor/rules/marketplaces.mdc","src/lib/marketplaces/ozon/sync/full.ts","scripts/sync-ozon-daily.ts"]
guides: ["ozon"]
tests: ["ozon-*","transfer-credentials"]
tags: ["ozon","seller","performance","ads","analytics","sync","озон","реклама","аналитика","синхронизация"]
updated: 2026-12-20
---
<!-- // PURPOSE: Ozon integrations and sync. -->
# Ozon integrations and sync

Use the [sync checklist](../runbooks/ozon.md). Separate Ozon Seller, Performance and WB credentials,
permissions and HTTP clients. Work in Moscow calendar days. Verify completed windows before replacing rows.
Check account, tenant, stage, pagination, cancellation, retries and sync timestamps. Compare sales net
of returns across table, KPI, ABC and chart. Never start a second daily sync from Windows.

A matching test name does not grant network access. The offline runner only accepts its reviewed list.
For card export use [transfer](../runbooks/transfer.md).
