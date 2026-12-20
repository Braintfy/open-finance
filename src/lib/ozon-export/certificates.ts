// PURPOSE: Export private Ozon declaration and certificate metadata with every reported product link.
import { OzonApiError, type OzonClient } from '../marketplaces/ozon/client';
import { id, text, type OzonRow } from '../product-transfer/ozon-fields';
import type { CatalogIndex } from './catalog-index';
import { asRow, countOf } from './review-api';
import { csvRow } from './site-data';
import type { ExportZip } from './zip';

const listPath = '/v1/product/certificate/list';
const linksPath = '/v2/product/certificate/products/list';
const pageSize = 100;
const malformed = 'Ozon вернул неполные данные о документах. Проверьте связи в личном кабинете.';
const changed = 'Список документов или связанных товаров изменился. Повторите выгрузку для сверки.';
const capped = 'Достигнут предел выгрузки документов. В архиве сохранена только полученная часть.';
const fields = {
  certificate_id: 'ID документа',
  certificate_name: 'Название документа',
  certificate_number: 'Номер документа',
  type_code: 'Тип документа',
  status_code: 'Статус документа',
  issue_date: 'Дата выдачи',
  expire_date: 'Действителен до',
  accordance_type_code: 'Тип соответствия',
  rejection_reason_code: 'Причина отклонения',
  verification_comment: 'Комментарий проверки',
  products_count: 'Товаров по данным Ozon',
};
const header = [
  ...Object.values(fields),
  'SKU',
  'Артикул продавца (offer_id)',
  'ID товара (product_id)',
  'Сопоставление',
  'Статус связи',
  'Название товара',
  'Все связи получены',
];
type Product = {
  sku: string;
  offer_id: string;
  product_id: string | null;
  matched_offer_id: string | null;
  matched_by: string | null;
  name: string;
  image: string;
  status: string | number | null;
};
type Certificate = OzonRow & { products: Product[]; total: number | null; complete: boolean };

function line(doc: Certificate, product?: Product) {
  return csvRow([
    ...Object.keys(fields).map((key) => doc[key]),
    product?.sku,
    product?.offer_id || product?.matched_offer_id,
    product?.product_id,
    product
      ? product.matched_by === 'sku'
        ? 'SKU'
        : product.matched_by
          ? 'Артикул'
          : 'Проверить'
      : '',
    product?.status,
    product?.name,
    doc.complete ? 'Да' : 'Нет',
  ]);
}

export async function writeCertificates(
  client: OzonClient,
  signal: AbortSignal,
  index: CatalogIndex,
  zip: ExportZip,
) {
  const warnings = new Set<string>();
  const documents = new Map<string, Certificate>();
  let links = 0;
  let unlinked = 0;
  let requests = 0;
  let stopped = false;
  // Optional metadata must not monopolize the entire product and review export window.
  const deadline = Date.now() + 5 * 60_000;
  // Reserve space for both representations, including repeated certificate fields in the CSV.
  let budget = 32 * 1024 ** 2;
  const check = () => {
    if (signal.aborted) throw new DOMException('Выгрузка отменена.', 'AbortError');
  };
  function reserve(doc: Certificate, product?: Product) {
    budget -=
      Buffer.byteLength(JSON.stringify(product ?? doc)) +
      Buffer.byteLength(line(doc, product)) +
      64;
    if (budget >= 0 && (!product || links < 50_000)) return true;
    stopped = true;
    warnings.add(capped);
    return false;
  }
  function scalar(value: unknown) {
    if (value == null) return null;
    if (typeof value === 'string' && value.length <= 32_768) return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
    warnings.add(malformed);
    return null;
  }
  async function read(
    path: typeof listPath | typeof linksPath,
    body: OzonRow,
  ): Promise<OzonRow | undefined> {
    check();
    if (++requests > 2500 || Date.now() >= deadline) {
      stopped = true;
      warnings.add(capped);
      return;
    }
    let payload: unknown;
    try {
      payload = await client.post<unknown>(path, body, undefined, {
        signal,
        strict: true,
        retry: 1,
        timeoutMs: 15_000,
      });
    } catch (error) {
      check();
      const status = error instanceof OzonApiError ? error.status : 0;
      stopped = status !== 400 && status !== 404;
      if ([401, 402, 403].includes(status))
        warnings.add(
          'Нет доступа к документам или их связям с товарами. Проверьте права ключа Ozon.',
        );
      else if (status === 429)
        warnings.add('Ozon ограничил запросы документов. Повторите выгрузку позже.');
      else warnings.add('Часть данных о документах Ozon недоступна. Повторите выгрузку позже.');
      return;
    }
    check();
    const row = asRow(payload);
    const result = row && 'result' in row ? asRow(row.result) : row;
    if (!result) warnings.add(malformed);
    if (row && result && row !== result)
      return {
        ...result,
        total: result.total ?? row.total,
        page_count: result.page_count ?? row.page_count,
      };
    return result;
  }

  let pages: number | null = null;
  for (let page = 1; page <= (pages ?? 1) && !stopped; page++) {
    if (page > 20) {
      warnings.add(capped);
      break;
    }
    const result = await read(listPath, { page, page_size: pageSize });
    if (!result) break;
    const count = countOf(result.page_count);
    const rows = result.certificates;
    if (!Array.isArray(rows) || rows.length > pageSize) {
      warnings.add(malformed);
      break;
    }
    if (count === null || (!count && rows.length)) warnings.add(malformed);
    if (pages !== null && count !== pages) warnings.add(changed);
    pages ??= count;
    const before = documents.size;
    for (const input of rows) {
      const row = asRow(input);
      const key = id(row?.certificate_id);
      if (!row || !key || key !== String(row.certificate_id)) {
        warnings.add(malformed);
        continue;
      }
      if (documents.has(key)) {
        warnings.add(changed);
        continue;
      }
      const doc: Certificate = { products: [], total: null, complete: false };
      for (const field of Object.keys(fields)) doc[field] = scalar(row[field]);
      if (!text(doc.certificate_number) || countOf(doc.products_count) === null)
        warnings.add(malformed);
      if (!reserve(doc)) break;
      documents.set(key, doc);
    }
    if (documents.size === before) {
      if (page > 1 || (pages ?? 0) > 1) warnings.add(changed);
      break;
    }
  }

  for (const doc of documents.values()) {
    if (stopped) break;
    let cursor = '';
    let consistent = true;
    const seen = new Set<string>();
    const cursors = new Set<string>();
    while (!stopped) {
      const result = await read(linksPath, {
        certificate_id: doc.certificate_id,
        limit: pageSize,
        ...(cursor && { last_id: cursor }),
      });
      if (!result) break;
      const total = countOf(result.total);
      const rows = result.products;
      if (!Array.isArray(rows) || rows.length > pageSize) {
        warnings.add(malformed);
        break;
      }
      if (total === null) warnings.add(malformed);
      if (total !== countOf(doc.products_count) || (doc.total !== null && total !== doc.total)) {
        warnings.add(changed);
        consistent = false;
      }
      doc.total ??= total;
      const before = seen.size;
      for (const input of rows) {
        const row = asRow(input);
        const sku = id(row?.sku);
        const rawArticle = scalar(row?.offer_id);
        const article = text(rawArticle);
        if (
          !row ||
          (!sku && (!article || (row.sku != null && row.sku !== ''))) ||
          (row.offer_id != null && typeof rawArticle !== 'string')
        ) {
          warnings.add(malformed);
          consistent = false;
          continue;
        }
        const pair = sku + '/' + article;
        if (seen.has(pair)) {
          warnings.add(changed);
          consistent = false;
          continue;
        }
        const match = index.match(sku, article);
        const product: Product = {
          sku,
          offer_id: article,
          product_id: match.productId,
          matched_offer_id: match.productId ? match.offerId : null,
          matched_by: match.matchedBy,
          status: scalar(row.status),
          name: text(scalar(row.name)),
          image: text(scalar(row.image)),
        };
        if (!reserve(doc, product)) break;
        seen.add(pair);
        doc.products.push(product);
        links++;
        if (!match.productId) unlinked++;
      }
      if (stopped || total === null) break;
      if (seen.size >= total) {
        if (seen.size !== total) warnings.add(changed);
        doc.complete = consistent && seen.size === total;
        break;
      }
      // Ozon ignores offset and page here. Its cursor is the last returned SKU, even on short pages.
      cursor = id(asRow(rows.at(-1))?.sku);
      if (!cursor || before === seen.size || cursors.has(cursor)) {
        warnings.add(changed);
        break;
      }
      cursors.add(cursor);
    }
  }
  if (unlinked)
    warnings.add('Часть связей документов не сопоставлена с карточками. Проверьте SKU и артикулы.');
  const certificates = [...documents.values()];
  const summary = { documents: certificates.length, links, unlinked, warnings: [...warnings] };
  const csv = ['\ufeff' + csvRow(header)];
  for (const doc of certificates) {
    if (!doc.products.length) csv.push(line(doc));
    for (const product of doc.products) csv.push(line(doc, product));
  }
  check();
  await zip.add(
    'private/certificates.json',
    JSON.stringify({ schema: 1, ...summary, certificates }),
  );
  check();
  await zip.add('private/certificates.csv', csv.join(''));
  return summary;
}
