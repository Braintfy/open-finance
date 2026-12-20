// PURPOSE: Стейдж синхронизации оборачиваемости.
// /v1/analytics/turnover/stocks — пагинация по cursor.

import { analyticsTurnoverStocks } from '../endpoints';
import { updateTurnoverForProduct } from '../upsert';
import { checkSellerTime, sellerPages } from './seller-pages';
import { runStageWithTiming, type StageContext, type StageResult } from './types';

export async function syncTurnoverStage(ctx: StageContext): Promise<StageResult> {
  return runStageWithTiming(async () => {
    let processed = 0;
    const pages = sellerPages(ctx, 1000, (cursor) => analyticsTurnoverStocks(ctx.client, { cursor, limit: 1000 }));
    for await (const items of pages) {
      for (const row of items) {
        checkSellerTime(ctx);
        await updateTurnoverForProduct(ctx, row);
        processed += 1;
      }
      ctx.onProgress?.(processed);
    }
    return { itemsProcessed: processed };
  });
}
