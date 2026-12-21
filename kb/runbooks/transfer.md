---
id: transfer
title: Ozon to Wildberries transfer
read_when: Changing or checking catalog transfer, permits or FBS stock
owns: []
sources: ["docs/PRODUCT_TRANSFER.md","src/app/api/product-transfer/route.ts","src/lib/product-transfer/planner.ts","src/lib/product-transfer/service.ts","src/lib/product-transfer/workflow.ts","src/components/product-transfer/transfer-page.tsx","src/lib/db/schema/product-transfers.ts"]
updated: 2026-12-21
---
<!-- // PURPOSE: Validate the transfer preview and exercise writes only with isolated fixtures. -->

# Ozon to WB transfer

Read [seller flow and limits](../../docs/PRODUCT_TRANSFER.md) and [marketplace rules](../../.cursor/rules/marketplaces.mdc). Trace `src/app/app/marketplaces/transfer/page.tsx` → `src/components/product-transfer/transfer-page.tsx` → `src/app/api/product-transfer/route.ts`. Server modules below live in `src/lib/product-transfer/`.

For file preparation from saved Ozon versions start with [catalog imports and history](../areas/ozon-export.md).
Verify that file generation stays independent of transfer drafts and has no seller write path.

## Change checklist

1. Check role, tenant, account ownership, requested platform before key decryption and actual WB seller. Keep credentials server-side. Test `transferOnly` exclusion from [Ozon sync](ozon.md). Validate request caps in `validation.ts`, rate limits, fixed hosts and `ok` inside long responses.
2. Test pagination, archive handling and missing source fields in `ozon-catalog.ts` and `ozon-fields.ts`. Bind proofs in `snapshot.ts`. Read WB active cards, trash, quota, subjects and dictionaries. Incomplete scans block creation.
3. Keep previews and server payloads on `planner.ts`. Test `fields.ts` conversions, price, article, title, barcodes, TN VED, GTIN and explicit marking. Display provenance and unresolved fields. Require compatible subjects in `template-compatibility.ts`. Preserve each edited permit as a unit through template replacement, removal and reset in `documents.ts` and `compare.ts`.
4. Scope drafts by actor, workspace and both stores. Check revision conflicts, lost responses, size limits and store changes in `draft.ts`, `queries.ts` and UI data hooks. Revalidate saved selection, current WB requirements, duplicates and receipt reservations before publishing. Check [DB](db.md) when scope or schema changes.
5. Verify `service.ts` and `workflow.ts` with simulated responses. Keep separate confirmation for creation and initial FBS stock. Reconcile uncertain writes by identifiers and revision before retry. Protect existing galleries, pending documents, unverified prices, occupied stock and mismatched warehouses. Read back the resulting quantity.

## Verification boundary

- Offline first. Run `python -X utf8 tools/run_tests.py transfer-planner` and repeat for `transfer-credentials`, `transfer-ozon`, `transfer-wb`, `transfer-draft` and `transfer-workflow`.
- Use synthetic fixtures, mocked marketplaces and a disposable test workspace for the complete [UI](../workflow/ui.md) flow. Test two tabs, duplicate submission, permission failures, dropped responses, polling limits and blocked stock.
- For an authorized read-only review with existing accounts, inspect `catalog`, `preview` and `subject`. Verify the destination and missing fields, then stop. Avoid editing because autosave persists drafts. Connecting accounts, saving, reconciliation, media, publication and stock actions may change state. Never exercise them as a live smoke test.

Update [page hooks](page.md), [tenant scope](../../docs/TENANT_SCOPING.md) and seller instructions when affected. Finish [testing](../workflow/testing.md) and [pitfalls](../workflow/pitfalls.md) before [release](release.md).
