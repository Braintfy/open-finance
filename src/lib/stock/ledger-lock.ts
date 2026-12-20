// PURPOSE: Сериализация ручных проводок и фоновых списаний в журнале одного продавца.

import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { StockError } from './errors';
import type { StockCtx, StockDb } from './queries';

/** Только внутри транзакции, до блокировки документов и чтения остатков. */
export async function lockStockLedger(ctx: StockCtx, tx: StockDb): Promise<void> {
  if (tx === db) throw new StockError('bad_request', 'Для записи в журнал нужна транзакция.');
  const key = `stock-ledger:${ctx.tenantId.toLowerCase()}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}
