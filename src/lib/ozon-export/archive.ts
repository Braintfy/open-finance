// PURPOSE: Build a self-contained Ozon backup and separate site drafts. No marketplace mutations.
import type { OzonClient } from '../marketplaces/ozon/client';
import { exportProducts } from './products';
import { exportReviews, reviewCount, ReviewAccessError, ReviewReadError } from './reviews';
import { reviewRestriction } from './review-visibility';
import { parseReviewFiles, type ImportedReview } from './review-csv';
import { catalogNotice, type ExportJob, ExportIssue } from './types';
import { CatalogIndex, readCatalogIndex } from './catalog-index';
import { writeCertificates } from './certificates';
import { AttachmentStore, mediaReaders } from './attachments';
import {
  productHeader,
  productRow,
  reviewHeader,
  reviewRow,
  siteProduct,
  siteReview,
} from './site-data';
import { overview, productCard, productTile, reviewTile } from './offline-view';
import { archiveGuide } from './archive-guide';
import { ArchiveTable } from './archive-table';
import { ArchiveLimit, type ExportZip } from './zip';

const sources = {
  exportProducts,
  exportReviews,
  reviewCount,
  readCatalogIndex,
  mediaReaders,
  writeCertificates,
};

export async function buildArchive(
  zip: ExportZip,
  job: ExportJob,
  client: OzonClient,
  signal: AbortSignal,
  files: Uint8Array[] = [],
  deps = sources,
) {
  const { options, counts, notes } = job;
  const products = new ArchiveTable(zip, 'products', productHeader);
  const reviews = new ArchiveTable(zip, 'reviews', reviewHeader);
  const includeProducts = options.scope !== 'reviews';
  const fromCsv = options.source === 'csv';
  let includeReviews = options.scope !== 'products';
  let imported: ImportedReview[] | undefined;
  const index = new CatalogIndex();
  const store = new AttachmentStore(zip, signal, options, counts, deps.mediaReaders);
  const restricted = new AttachmentStore(
    zip,
    signal,
    options,
    counts,
    deps.mediaReaders,
    'private',
  );
  const warnings = new Map<string, number>();
  function record(lines: string[]) {
    for (const line of lines) {
      if (warnings.size < 100 || warnings.has(line))
        warnings.set(line, (warnings.get(line) ?? 0) + 1);
    }
  }

  if (includeReviews && fromCsv) {
    const batch = parseReviewFiles(files);
    imported = batch.rows;
    counts.expectedReviews = imported.length;
    counts.duplicates = batch.duplicates;
    if (batch.duplicates)
      notes.push('Повторы по ID в CSV · ' + batch.duplicates + '. Подробности в таблице.');
    if (batch.warnings.length) notes.push(...batch.warnings.slice(0, 3));
  } else if (includeReviews) {
    try {
      counts.expectedReviews = await deps.reviewCount(client, signal);
      if (counts.expectedReviews === null)
        notes.push('Ozon не вернул счётчик отзывов. Полноту списка проверить не удалось.');
    } catch (error) {
      if (!includeProducts || !(error instanceof ReviewAccessError)) throw error;
      includeReviews = false;
      notes.push('Отзывы не получены. ' + error.message);
    }
  }
  signal.throwIfAborted();
  if (includeProducts) {
    job.stage = 'products';
    for await (const item of deps.exportProducts(client, signal, options.raw)) {
      signal.throwIfAborted();
      index.add(item);
      const lines = [...item.warnings];
      const media = await store.gallery(item, 'products/' + item.productId, lines);
      const product = siteProduct(item, media, lines);
      const page = await products.append(product, productRow(product, lines), productTile(product));
      await zip.add('site/cards/' + item.productId + '.html', productCard(product, page));
      if (options.raw)
        await zip.add(
          'private/products/' + item.productId + '.json',
          JSON.stringify({
            productId: item.productId,
            offerId: item.offerId,
            skus: item.skus,
            raw: item.raw,
            media,
            warnings: lines,
          }),
        );
      if (lines.length) counts.productWarnings++;
      record(lines);
      counts.products++;
      if (item.archived) counts.archived++;
    }
    await products.flush();
    if (options.raw && counts.products) {
      job.stage = 'documents';
      const summary = await deps.writeCertificates(client, signal, index, zip);
      counts.certificates = summary.documents;
      counts.certificateLinks = summary.links;
      counts.unmatchedCertificateLinks = summary.unlinked;
      notes.push(...summary.warnings.slice(0, 3));
      record(summary.warnings);
    }
  } else {
    job.stage = 'matching';
    try {
      await deps.readCatalogIndex(client, signal, index, notes);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ExportIssue)) throw error;
      index.clear();
      notes.push(
        'Каталог недоступен. Отзывы сохранены с исходными SKU и артикулами без автоматической привязки.',
      );
    }
  }
  if (includeReviews) {
    job.stage = 'reviews';
    let interrupted = false;
    try {
      for await (const item of imported ?? deps.exportReviews(client, signal)) {
        signal.throwIfAborted();
        const order = counts.reviews + 1;
        if (order > 100_000) throw new ArchiveLimit();
        const lines = [...item.warnings];
        const hold = reviewRestriction(item);
        const link = item.conflict
          ? index.match('')
          : index.match(item.sku, 'offerId' in item ? item.offerId : '');
        if (!link.productId) {
          lines.push('Нет однозначного совпадения с карточкой по SKU или артикулу.');
          counts.unlinked++;
        }
        const folder = 'reviews/' + order;
        let media;
        if (hold) {
          counts.withheldReviews++;
          lines.push(hold);
          if (options.raw) media = await restricted.gallery(item, folder, lines);
        } else {
          media = await store.gallery(item, folder, lines);
          const review = siteReview(item, link, media, lines);
          await reviews.append(
            review,
            reviewRow(review, lines),
            reviewTile(review, includeProducts),
          );
          counts.replies += item.replies.length;
        }
        if (options.raw)
          await zip.add(
            'private/reviews/' + order + '.json',
            JSON.stringify({
              id: item.id,
              sku: item.conflict ? null : item.sku,
              mediaRoot: hold ? 'private' : 'site',
              excludedFromSite: hold,
              ...link,
              raw: item.raw,
              media,
              warnings: lines,
            }),
          );
        if (lines.length) counts.reviewWarnings++;
        record(lines);
        counts.reviews++;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof ReviewAccessError || error instanceof ReviewReadError) ||
        (!counts.reviews && !includeProducts)
      )
        throw error;
      notes.push(
        (counts.reviews ? 'Выгружена только часть отзывов. ' : 'Отзывы не получены. ') +
          error.message,
      );
      interrupted = true;
      includeReviews = counts.reviews > 0;
    }
    if (includeReviews) await reviews.flush();
    if (
      !interrupted &&
      counts.expectedReviews !== null &&
      counts.expectedReviews !== counts.reviews
    )
      notes.push(
        'Счётчик Ozon и число выгруженных отзывов различаются. Проверьте полноту выгрузки.',
      );
  }
  if (counts.withheldReviews)
    notes.push(
      'Отзывы по отменённым заказам, с ограничениями или расхождениями исключены из черновиков · ' +
        counts.withheldReviews +
        (options.raw
          ? '. Смотрите папку private/reviews.'
          : '. Для их сохранения включите исходные данные.'),
    );
  if (counts.failedMedia)
    notes.push('Не удалось сохранить часть медиа. Проверьте поля status и столбец «Примечания».');
  if (counts.unlinked) notes.push('Часть отзывов требует ручной привязки к карточкам.');
  if (counts.productWarnings || counts.reviewWarnings) notes.push(catalogNotice);
  job.stage = 'packing';
  const parts = { schema: 1, products: products.jsonFiles, reviews: reviews.jsonFiles };
  const manifest = {
    ...parts,
    startedAt: job.startedAt,
    finishedAt: new Date().toISOString(),
    options,
    counts,
    notes,
    warnings: Object.fromEntries(warnings),
    reviewSource: options.scope === 'products' ? 'none' : fromCsv ? 'csv' : 'api',
    csvFiles: files.length,
    includesProducts: includeProducts,
    includesReviews: includeReviews,
    complete: !notes.length,
  };
  await zip.add('site/index.json', JSON.stringify(parts, null, 2));
  await zip.add('site/index.html', overview(counts, includeProducts, includeReviews, notes));
  await zip.add('manifest.json', JSON.stringify(manifest, null, 2));
  await zip.add('readme.txt', '\ufeff' + archiveGuide(job));
  await zip.close();
  return manifest;
}
