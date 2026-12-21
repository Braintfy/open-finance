---
id: ozon-export
title: Ozon catalog imports, export files and history
read_when: Server versions, WB XLSX, Market YML, reviews, local media and CSV
owns: ["src/instrumentation.ts","src/lib/ozon-export/**","src/components/ozon-export/**","src/app/api/ozon-export/**","src/app/app/marketplaces/transfer/export/**","scripts/test-ozon-export-*.ts","tools/test_export_zip.py"]
sources: ["docs/OZON_EXPORT.md","src/app/api/ozon-export/catalog/route.ts","src/lib/ozon-export/archive.ts","src/lib/ozon-export/jobs.ts","src/lib/ozon-export/media.ts","src/app/api/ozon-export/route.ts","src/components/ozon-export/export-page.tsx"]
guides: ["transfer","testing"]
tests: ["ozon-export-*"]
tags: ["импорт","импорт и экспорт","импорт карточек","выгрузка для вб","yml","история карточек","card history","export","ozon-export","photo","csv","reviews","cards","zip","отзывы","отзывы с фото","выгрузка отзывов","выгрузка отзывов с фото","сайт","выгрузка","выгрузка ozon для сайта","выгрузка из озон","выгрузка товаров","выгрузка карточек","все карточки","фото","фотографии","рич-контент"]
updated: 2026-12-21
---
<!-- // PURPOSE: Ozon catalog imports, export files and history. -->
# Ozon catalog imports, export files and history

1. See the [archive guide](../../docs/OZON_EXPORT.md). Trace /app/marketplaces/transfer/export → export-page → /api/ozon-export → jobs → archive.
   Check owner/admin, exact actor, tenant and active Ozon store on every request. Never import
   WB mutation code. An API subscription denial is a visible limitation. Use a seller CSV if available.
2. Product list covers ALL and ARCHIVED. Compare actual count, descriptions, galleries, videos,
   category values, prices and stocks. Preserve native fields in the optional private directory.
   Count reviews, scan list and details plus approved replies. No status changes. Missing or conflicting
   SKUs require review. Keep CSV and API matching consistent. Exclude cancelled, restricted
   and conflicting reviews and their files from site drafts. Verify reply status per record.
3. Allowlist direct CDN files with DNS checks and no redirects. Check sizes, signatures, cancellation,
   ZIP integrity, HTML escaping and spreadsheet formula safety. Deduplicate equal bytes within a
   privacy scope only. Keep primary and alternate URLs in the original product or review. Never put private seller data or author
   names in site projections. Nothing auto-publishes. Validate the JSON part index and warning counts.
4. Verify the 24 h private cache, range requests, limits and restart handling. Keep files outside public
   and Git. Use synthetic actors, browser fixtures and Python zipfile verification. On Mac, authorized
   reads only. Never record actual seller content in receipts or issue trackers.
5. Full products-only API captures with photos, videos and raw fields also enter private version
   history. No TTL or automatic eviction. Test expiry and restart, exact scope, missing or corrupt
   predecessor, media access, download and comparison after repeated date switches. Before upgrading
   a legacy cache, preserve valid full product ZIPs and matching metadata under the original owner.
   Never archive reviews with card versions. Check limits and backup scope in the guide.
6. For file downloads trace `/api/ozon-export/catalog` → `catalog-selection` → `catalog-formats`.
   Authorize the exact saved version, check conflicts across all its cards, then use only selected
   rows. Verify split selections, active/archived, missing IDs, history refresh during downloads,
   read-only roles, ZIP-only sizes and YML escaping. A WB worksheet requires the current subject template.
   Read back both workbooks and parse the YML. Check the linked vendor instructions in the guide.
