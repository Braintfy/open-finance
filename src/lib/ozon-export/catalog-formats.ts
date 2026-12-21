// PURPOSE: Generate bounded files from the storefront projection of one authorized server snapshot.
import type { Product as CatalogProduct } from './history-cards';
import { catalogConflicts, type CatalogConflicts } from './catalog-fields';
import { catalogWorkbook } from './catalog-workbook';
import { yandexCatalog } from './catalog-yandex';
import { ExportIssue } from './types';

export type { CatalogProduct };
export type CatalogFormat = 'wb' | 'yandex' | 'xlsx';

const mib = 1024 ** 2;

// Work is synchronous after loading SheetJS. Limit fan-out as well as bytes. A small
// archive can contain hundreds of thousands of empty attribute values and media rows.
function checkSelection(products: CatalogProduct[]) {
  if (!products.length || products.length > 2000)
    throw new ExportIssue('Выберите от 1 до 2 000 карточек для одного файла.', 422);
  const ids = new Set<string>();
  let records = 0;
  for (const p of products) {
    if (!/^[1-9]\d{0,31}$/.test(p.productId) || ids.has(p.productId))
      throw new ExportIssue('Проверьте идентификаторы и повторы карточек в версии.', 422);
    ids.add(p.productId);
    records += p.photos.length + p.videos.length + p.barcodes.length + p.skus.length;
    for (const attr of p.attributes) records += Math.max(1, attr.values.length);
    if (records > 150_000 || p.categoryPath.length > 32 || p.offerId.length > 1024)
      throw new ExportIssue('Слишком много данных в выборке. Выгружайте карточки частями.', 413);
  }
}

export async function createCatalogFile(
  format: CatalogFormat,
  products: CatalogProduct[],
  capturedAt: string,
  versionConflicts?: CatalogConflicts,
) {
  checkSelection(products);
  const conflicts = versionConflicts ?? catalogConflicts(products);
  const time = Date.parse(capturedAt);
  if (!Number.isFinite(time) || !/^\d{4}-\d\d-\d\dT/.test(capturedAt))
    throw new ExportIssue('Не удалось проверить дату версии.', 422);
  // A previous snapshot must never replace a newer feed merely because it was downloaded today.
  const date = new Date(time + 3 * 3600_000).toISOString().slice(0, 19) + '+03:00';
  const day = date.slice(0, 10);
  if (format === 'yandex') {
    return {
      bytes: yandexCatalog(products, date, conflicts),
      mime: 'application/xml; charset=utf-8',
      filename: 'yandex-catalog-' + day + '.xml',
    };
  }
  if (format !== 'wb' && format !== 'xlsx') throw new ExportIssue('Выберите формат выгрузки.');
  const bytes = await catalogWorkbook(products, date, format === 'wb', conflicts);
  if (bytes.length > 24 * mib)
    throw new ExportIssue('Файл больше 24 МБ. Выгружайте карточки частями.', 413);
  return {
    bytes,
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filename: (format === 'wb' ? 'wb-' : '') + 'catalog-' + day + '.xlsx',
  };
}
