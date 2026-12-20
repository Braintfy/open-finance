// PURPOSE: Стейдж синхронизации каталога товаров Ozon.
// /v3/product/list → /v3/product/info/list → upsert в unit_products.
// Этот стейдж заполняет ТОЛЬКО базовые поля (name, barcode, габариты);
// цены/комиссии/остатки заполняют стейджи prices/stocks (они тоже
// дополняют ту же запись через upsertUnitProductFromOzon).

import { productList, productInfoList } from '../endpoints';
import { upsertUnitProductFromOzon } from '../upsert';
import { checkSellerTime, sellerPages } from './seller-pages';
import { runStageWithTiming, SyncStageError, type StageContext, type StageResult } from './types';

const BATCH = 500; // Ozon допускает до 1000, берём с запасом
const INFO_CHUNK = 100; // /v3/product/info/list ограничен ~100 элементами

export async function syncProductsStage(ctx: StageContext): Promise<StageResult> {
  return runStageWithTiming(async () => {
    const pages = sellerPages(ctx, BATCH, async (last_id) => {
      const { result } = await productList(ctx.client, { last_id, limit: BATCH });
      return { items: result?.items, cursor: result?.last_id, total: result?.total };
    });
    let processed = 0;
    let skipped = 0;
    let total = 0;
    for await (const page of pages) {
      const ids = page.map((item) => item.product_id);
      total += ids.length;
      for (let i = 0; i < ids.length; i += INFO_CHUNK) {
        checkSellerTime(ctx);
        const chunk = ids.slice(i, i + INFO_CHUNK);
        const info = await productInfoList(ctx.client, { product_id: chunk });
        const items = info?.result?.items ?? info?.items;
        if (!Array.isArray(items) || items.length > chunk.length) {
          throw new SyncStageError('Ozon вернул карточки товаров в неожиданном формате.');
        }
        for (const product of items) {
          checkSellerTime(ctx);
          const ok = await upsertUnitProductFromOzon(ctx, { info: product });
          if (ok) processed += 1;
          else skipped += 1;
        }
        ctx.onProgress?.(processed);
      }
    }

    return {
      itemsProcessed: processed,
      itemsTotal: total,
      warnings:
        skipped > 0
          ? [`${skipped} товаров пропущено: у них нет id или offer_id`]
          : undefined,
    };
  });
}
