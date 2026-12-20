---
id: catalog
title: Transfer and seller catalog
read_when: Ozon to WB preview, templates and inventory
owns: ["src/lib/product-transfer/**","src/components/product-transfer/**","src/app/api/product-transfer/**","src/app/app/marketplaces/transfer/**","src/lib/db/schema/product-transfers.ts","src/app/app/settings/integrations/**","drizzle/*product_transfers.sql","drizzle/init/*product-transfers.sql","scripts/test-transfer-*.ts"]
sources: ["docs/PRODUCT_TRANSFER.md",".cursor/rules/marketplaces.mdc","src/app/api/product-transfer/route.ts","src/lib/product-transfer/service.ts","src/lib/product-transfer/workflow.ts","src/components/product-transfer/transfer-page.tsx"]
guides: ["transfer"]
tests: ["transfer-*"]
tags: ["wb","wildberries","ozon-wb","ozon → wb","ozon→wb","ozon -> wb","ozon->wb","template","migration","product-transfer","export","declaration","fbs","перенос","перенос товаров","миграция товаров","озон → вб","озон на вб","декларация","номер декларации","шаблон","товар","вб","маркировка"]
updated: 2026-12-20
---
<!-- // PURPOSE: Transfer and seller catalog. -->
# Transfer and seller catalog

First use the [transfer checklist](../runbooks/transfer.md). Ozon page → signed source snapshot →
server-verified WB draft → explicit creation → reconciliation → optional FBS. One offer per card.
A generated preview never authorizes an export. Do not send a real product, photo, price or inventory update
as a test. Marketplace access uses existing hub accounts.

`planner.ts` and `documents.ts` determine what is missing. `compare.ts` copies compatible template
values with manual overrides. `service.ts` rebuilds the preview and checks current WB state.
Use `queries.ts` and `workflow.ts` to trace a durable reservation and delayed responses.
A transfer-only source must stay outside unrelated daily syncs.
