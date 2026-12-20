// PURPOSE: Маппинг Ozon-сущностей в наши БД-таблицы (unit_products,
// ozon_orders, ozon_realization, ozon_transactions, ozon_accruals,
// ozon_accrual_types). Все upsert'ы идемпотентные — по уникальным ключам;
// начисления — заменой окна «аккаунт × день» (устойчивого id у Ozon нет).

import { and, eq, gte, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { guardSyncWrite, lockSyncAccount } from './sync/job-scope';
import { SyncStageError } from './sync/types';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import {
  ozonOrders,
  ozonRealization,
  ozonTransactions,
  ozonAccruals,
  ozonAccrualTypes,
  type NewOzonAccrualType,
  type NewOzonOrder,
  type NewOzonTransaction,
} from '@/lib/db/schema/marketplaces';
import { rublesToKopecks } from '@/lib/unit-economics/types';
import type {
  FbsPosting,
  FboPosting,
  TransactionOperation,
  TurnoverRow,
} from './types';
import {
  assertRealizationBatch, inspectRealization, planRealizationWrite, type prepareRealizationBatch, type RealizationEvidence,
} from './realization-batch';
import { realizationReplaySql } from './realization-replay';
import { FinanceReportError } from './realization-csv';
import type { MappedOrder } from './orders-map';
import { containsKnownAccruals, type AccrualInsert, type AccrualTypeRow } from './accruals-map';
import {
  planUnitProductUpsertFromOzon,
  type CombinedProduct,
} from './upsert-plan';

// Re-export для совместимости со старыми импортами
export type { CombinedProduct } from './upsert-plan';
export {
  planUnitProductUpsertFromOzon,
  type UnitProductUpsertPlan,
} from './upsert-plan';

export type UpsertContext = {
  jobId?: string;
  tenantId: string;
  userId: string;
  accountId: string;
};

// ---------------------------------------------------------------------------
// unit_products — товары
// ---------------------------------------------------------------------------

/**
 * Upsert одного товара. Идентификатор: (tenant_id, marketplace, article).
 * article === offer_id. Все доп-данные складываем в metadata, чтобы не
 * раздувать схему unit_products.
 *
 * Возвращает true если запись upsert'нулась, false если skip (нет ключей).
 *
 * КРИТИЧЕСКОЕ ПРАВИЛО ИДЕМПОТЕНТНОСТИ:
 * Стейджи sync вызывают эту функцию с **частичным** payload — `products` без
 * prices/stocks, `prices` без dimensions, `stocks` без prices/dimensions.
 * Если бы мы всегда писали все поля, поздние стейджи затирали бы данные
 * ранних (например stocks-стейдж обнулял бы priceKopecks и volumeL).
 * Поэтому в `onConflictDoUpdate.set` каждое поле обновляется только тогда,
 * когда соответствующий payload фактически передан — иначе fallback на
 * текущее значение в БД через `sql\`unit_products.x\``.
 */
export async function upsertUnitProductFromOzon(
  ctx: UpsertContext,
  payload: CombinedProduct,
): Promise<boolean> {
  const plan = planUnitProductUpsertFromOzon(payload);
  if (!plan) return false;
  const { info } = payload;

  const written = await db
    .insert(unitProducts)
    .values({
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      marketplace: 'ozon',
      article: plan.insert.article,
      sku: plan.insert.sku,
      barcode: info.barcode ?? info.barcodes?.[0] ?? null,
      name: plan.insert.name,
      status: info.status?.state ?? null,
      visibility: plan.insert.visibility,
      stockMarketplace: plan.insert.stockMarketplace,
      stockOwn: plan.insert.stockOwn,
      priceKopecks: plan.insert.priceKopecks,
      // costKopecks НЕ перезаписываем (себестоимость задаёт пользователь).
      // Если запись новая — будет 0; для существующей сохраним прежнее.
      volumeL: plan.insert.volumeL,
      marketplaceAccountId: ctx.accountId,
      metadata: plan.metadataDelta,
    })
    .onConflictDoUpdate({
      target: [unitProducts.tenantId, unitProducts.marketplace, unitProducts.article],
      // The unique key predates multiple shops. Only claim unassigned legacy rows
      // or refresh the same shop. PostgreSQL rechecks this while holding the row lock.
      setWhere: and(
        eq(unitProducts.tenantId, ctx.tenantId),
        or(isNull(unitProducts.marketplaceAccountId), eq(unitProducts.marketplaceAccountId, ctx.accountId)),
      ),
      set: {
        sku: plan.updates.sku === 'fresh' ? plan.insert.sku : sql`unit_products.sku`,
        barcode: info.barcode ?? info.barcodes?.[0] ?? sql`unit_products.barcode`,
        name: info.name ?? sql`unit_products.name`,
        status: info.status?.state ?? sql`unit_products.status`,
        visibility:
          plan.updates.visibility === 'fresh'
            ? plan.insert.visibility
            : sql`unit_products.visibility`,
        stockMarketplace:
          plan.updates.stockMarketplace === 'fresh'
            ? plan.insert.stockMarketplace
            : sql`unit_products.stock_marketplace`,
        stockOwn:
          plan.updates.stockOwn === 'fresh'
            ? plan.insert.stockOwn
            : sql`unit_products.stock_own`,
        priceKopecks:
          plan.updates.priceKopecks === 'fresh'
            ? plan.insert.priceKopecks
            : sql`unit_products.price_kopecks`,
        volumeL:
          plan.updates.volumeL === 'fresh'
            ? plan.insert.volumeL
            : sql`unit_products.volume_l_x100`,
        marketplaceAccountId: ctx.accountId,
        // metadata мерджим с существующим — JSONB `||` обновит только ключи
        // верхнего уровня которые присутствуют в delta.
        metadata: sql`unit_products.metadata || ${JSON.stringify(plan.metadataDelta)}::jsonb`,
        updatedAt: new Date(),
      },
    }).returning({ id: unitProducts.id });
  if (!written.length) {
    throw new SyncStageError('Артикул уже привязан к другому магазину Ozon. Проверьте совпадения артикулов. Привязка сохранена.');
  }
  return true;
}

// ---------------------------------------------------------------------------
// ozon_orders
// ---------------------------------------------------------------------------

/**
 * Upsert одного отправления (FBS или FBO), уже смаппленного чистой
 * `mapFbsPosting`/`mapFboPosting` (orders-map.ts). Поведение прежнее:
 * deliveredAt = «сейчас» при status='delivered' (способ записи времени — отдельная задача).
 */
export async function upsertMappedOrder(
  ctx: UpsertContext,
  order: MappedOrder,
  raw: FbsPosting | FboPosting,
): Promise<void> {
  const delivered = order.status === 'delivered';
  const payload: NewOzonOrder = {
    tenantId: ctx.tenantId,
    accountId: ctx.accountId,
    postingNumber: order.postingNumber,
    scheme: order.scheme,
    status: order.status,
    orderCreatedAt: order.orderCreatedAt,
    deliveredAt: delivered ? new Date() : null,
    cancelledAt: order.cancelledAt,
    returnedAt: null,
    items: order.items as unknown as Array<Record<string, unknown>>,
    raw: raw as unknown as Record<string, unknown>,
  };
  await db
    .insert(ozonOrders)
    .values(payload)
    .onConflictDoUpdate({
      target: [ozonOrders.accountId, ozonOrders.postingNumber],
      set: {
        status: order.status,
        orderCreatedAt: order.orderCreatedAt ?? sql`ozon_orders.order_created_at`,
        deliveredAt: delivered ? new Date() : sql`ozon_orders.delivered_at`,
        cancelledAt: order.cancelledAt ?? sql`ozon_orders.cancelled_at`,
        items: payload.items,
        raw: payload.raw,
        updatedAt: new Date(),
      },
    });
}

// ---------------------------------------------------------------------------
// ozon_realization
// ---------------------------------------------------------------------------

/** Сколько строк отчёта уходит в БД одним INSERT (у строки жирный `raw`). */
const REALIZATION_INSERT_CHUNK = 500;

type ReportScope = Pick<UpsertContext, 'tenantId' | 'accountId'>;

// Older releases stored Moscow midnight as 21:00 UTC on the preceding day.
function reportScope(ctx: ReportScope, month: Date) {
  const next = Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1);
  const msk = 3 * 60 * 60_000;
  return and(
    eq(ozonRealization.tenantId, ctx.tenantId),
    eq(ozonRealization.accountId, ctx.accountId),
    gte(ozonRealization.periodFrom, new Date(month.getTime() - msk)),
    lt(ozonRealization.periodFrom, new Date(next - msk)),
  );
}

export async function existingRealization(ctx: ReportScope, month: Date, tx: Pick<typeof db, 'execute'> = db) {
  const from = month.toISOString().slice(0, 10);
  // The internal row numbers must cover 1..N exactly. External numbers can repeat in
  // different documents. Inspect the full shop/month, including stray legacy rows.
  const [evidence] = await tx.execute<RealizationEvidence>(sql`
    WITH facts AS (
      SELECT row_no, sku, period_from, period_to, created_at, xmin::text AS revision,
        qty, gross_kopecks, commission_kopecks,
        raw->'report' AS report, raw->'header' AS header, raw->'postingsBySku' AS items,
        raw->>'rowNumber' AS line, raw#>>'{item,sku}' AS source_sku
      FROM ${ozonRealization} WHERE ${reportScope(ctx, month)}
    ), attachments AS (
      SELECT count(*)::int AS "postingCount",
        count(DISTINCT (header->>'number', p->>'rowNumber')) = count(*)
          AND bool_and((p->>'rowNumber' ~ '^[1-9][0-9]*$' AND p#>>'{item,sku}' = sku
            AND p->>'postingNumber' <> '') IS TRUE) AS "postingsValid"
      FROM facts CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(items) = 'array' THEN items ELSE '[]'::jsonb END) p
    )
    SELECT summary.*, attachments.* FROM (
      SELECT count(*)::int AS count,
        count(report)::int AS reports, sum(qty)::text AS units,
        sum(gross_kopecks)::text AS gross, sum(commission_kopecks)::text AS commission,
        (max(report::text) FILTER (WHERE row_no = 1))::jsonb AS report,
        jsonb_agg(DISTINCT header) AS headers,
        min(row_no) = 1 AND max(row_no) = count(*) AND count(DISTINCT row_no) = count(*)
          AND count(DISTINCT (header->>'number', line)) = count(*)
          AND count(DISTINCT period_to) = 1
          AND bool_and((period_from = ${from}::timestamp AND period_to::time = '00:00:00'::time
            AND jsonb_typeof(items) = 'array' AND line ~ '^[1-9][0-9]*$' AND source_sku = sku AND sku <> '') IS TRUE)
          AS "summaryValid",
        coalesce(bool_or(jsonb_typeof(report->'balance') = 'object'), false) AS verified,
        to_char(max(period_to) + interval '3 hours' - interval '1 day', 'YYYY-MM-DD') AS last,
        max(created_at)::text || ':' || coalesce(max(revision) FILTER (WHERE row_no = 1), '') AS revision
      FROM facts
    ) summary CROSS JOIN attachments
  `);
  return inspectRealization(from, evidence);
}

async function lockRealizationMonth(tx: Pick<typeof db, 'execute'>, ctx: UpsertContext, from: string) {
  await guardSyncWrite(tx, ctx);
  const key = `ozon-realization:${ctx.tenantId}:${ctx.accountId}:${from}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Record only a freshness flag. A failed or superseded attempt can never mark a newer snapshot. */
export async function markRealizationRefreshFailed(ctx: UpsertContext, month: Date, expectedStamp: string) {
  return db.transaction(async (tx) => {
    await lockRealizationMonth(tx, ctx, month.toISOString().slice(0, 10));
    const current = await existingRealization(ctx, month, tx);
    if (current.stamp !== expectedStamp || !current.intact) return false;
    if (current.refreshFailed) return true;
    const affected = await tx.update(ozonRealization).set({
      raw: sql`jsonb_set(raw, '{report,refreshFailed}', 'true'::jsonb)`,
    }).where(and(reportScope(ctx, month), eq(ozonRealization.rowNo, 1))).returning({ id: ozonRealization.id });
    if (affected.length !== 1) throw new FinanceReportError('Изменилась версия отчёта Ozon.');
    return true;
  });
}

export async function insertRealizationBatch(
  ctx: UpsertContext, data: ReturnType<typeof prepareRealizationBatch>, expectedStamp: string | null,
) {
  const { rows, periodFrom, report } = data;
  assertRealizationBatch(ctx, data);
  return db.transaction(async (tx) => {
    await lockRealizationMonth(tx, ctx, report.from);
    const current = await existingRealization(ctx, periodFrom, tx);
    if (planRealizationWrite(current, report, expectedStamp) === 'replay') {
      let repaired = 0;
      let firstRepaired = false;
      for (let i = 0; i < rows.length; i += REALIZATION_INSERT_CHUNK) {
        const chunk = rows.slice(i, i + REALIZATION_INSERT_CHUNK);
        const changed = await tx.execute<{ rowNo: number }>(realizationReplaySql(ctx, report.from, chunk));
        repaired += changed.length;
        if (i === 0) firstRepaired = changed.some((r) => r.rowNo === 1);
      }
      if (!firstRepaired) {
        const affected = await tx.update(ozonRealization).set({ raw: rows[0].raw })
          .where(and(reportScope(ctx, periodFrom), eq(ozonRealization.rowNo, 1))).returning({ id: ozonRealization.id });
        if (affected.length !== 1) throw new FinanceReportError('Изменилась версия отчёта Ozon.');
      }
      return { inserted: 0, unchanged: repaired === 0 };
    }
    await tx.delete(ozonRealization).where(reportScope(ctx, periodFrom));
    for (let i = 0; i < rows.length; i += REALIZATION_INSERT_CHUNK) {
      await tx.insert(ozonRealization).values(rows.slice(i, i + REALIZATION_INSERT_CHUNK));
    }
    return { inserted: rows.length, unchanged: false };
  });
}

// ---------------------------------------------------------------------------
// ozon_transactions
// ---------------------------------------------------------------------------

export async function upsertTransaction(
  ctx: UpsertContext,
  op: TransactionOperation,
): Promise<void> {
  const payload: NewOzonTransaction = {
    tenantId: ctx.tenantId,
    accountId: ctx.accountId,
    transactionId: op.operation_id,
    operationType: op.operation_type ?? op.operation_type_name ?? null,
    operationDate: op.operation_date ? new Date(op.operation_date) : null,
    amountKopecks: rublesToKopecks(op.amount ?? 0),
    postingNumber: op.posting?.posting_number ?? null,
    sku: op.items?.[0]?.sku ? String(op.items[0].sku) : null,
    raw: op as unknown as Record<string, unknown>,
  };
  await db
    .insert(ozonTransactions)
    .values(payload)
    .onConflictDoUpdate({
      target: [ozonTransactions.accountId, ozonTransactions.transactionId],
      set: {
        operationType: payload.operationType,
        operationDate: payload.operationDate,
        amountKopecks: payload.amountKopecks,
        postingNumber: payload.postingNumber,
        sku: payload.sku,
        raw: payload.raw,
      },
    });
}

// ---------------------------------------------------------------------------
// ozon_accruals / ozon_accrual_types — начисления /v1/finance/accrual/*
// ---------------------------------------------------------------------------

const ACCRUALS_INSERT_BATCH = 500;

/**
 * Заменяет окно «аккаунт × день» строками начислений одной транзакцией.
 * Вызывать ТОЛЬКО после `decideAccrualDayWrite(...).replace === true`:
 * пустая или неполная выдача не должна стирать уже записанный день.
 */
export async function replaceAccrualDay(args: {
  jobId?: string;
  tenantId: string;
  accountId: string;
  day: string;
  rows: AccrualInsert[];
}): Promise<{ inserted: number; deleted: number }> {
  for (const r of args.rows) {
    if (r.tenantId !== args.tenantId || r.accountId !== args.accountId || r.accrualDate !== args.day) {
      throw new FinanceReportError('Получены начисления за другую дату или магазин.');
    }
  }
  let deleted = 0;
  await db.transaction(async (tx) => {
    if (!args.jobId) await lockSyncAccount(tx, args);
    await guardSyncWrite(tx, args);
    const key = `ozon-accrual:${args.tenantId}:${args.accountId}:${args.day}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const prior = await tx.select({ accrualId: ozonAccruals.accrualId }).from(ozonAccruals).where(and(
      eq(ozonAccruals.tenantId, args.tenantId), eq(ozonAccruals.accountId, args.accountId),
      eq(ozonAccruals.accrualDate, args.day), eq(ozonAccruals.lineKind, 'total'),
    ));
    if (!containsKnownAccruals(prior, args.rows)) {
      throw new FinanceReportError('Ozon вернул неполный день. Прежние начисления сохранены.');
    }
    if (!args.rows.length) return;
    // New financial rows must never clear a return using an older same-day receipt check.
    // Invalidate in this transaction, retaining the previous day for the overlap query.
    await tx.execute(sql`
      UPDATE stock_ozon_checks SET receipts_through=(now() AT TIME ZONE 'Europe/Moscow')::date-1,updated_at=now()
      WHERE tenant_id=${args.tenantId} AND account_id=${args.accountId}
        AND receipts_through >= (now() AT TIME ZONE 'Europe/Moscow')::date
    `);
    const gone = await tx
      .delete(ozonAccruals)
      .where(
        and(
          eq(ozonAccruals.tenantId, args.tenantId),
          eq(ozonAccruals.accountId, args.accountId),
          eq(ozonAccruals.accrualDate, args.day),
        ),
      )
      .returning({ id: ozonAccruals.id });
    deleted = gone.length;
    for (let i = 0; i < args.rows.length; i += ACCRUALS_INSERT_BATCH) {
      await tx.insert(ozonAccruals).values(args.rows.slice(i, i + ACCRUALS_INSERT_BATCH));
    }
  });
  return { inserted: args.rows.length, deleted };
}

/** Upsert справочника типов начислений аккаунта (ключ account × type_id). */
export async function upsertAccrualTypes(
  ctx: UpsertContext,
  rows: AccrualTypeRow[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const now = new Date();
  const values: NewOzonAccrualType[] = rows.map((r) => ({
    tenantId: ctx.tenantId,
    accountId: ctx.accountId,
    typeId: r.typeId,
    name: r.name,
    description: r.description,
    raw: r.raw,
    updatedAt: now,
  }));
  await db
    .insert(ozonAccrualTypes)
    .values(values)
    .onConflictDoUpdate({
      target: [ozonAccrualTypes.accountId, ozonAccrualTypes.typeId],
      set: {
        name: sql`excluded.name`,
        description: sql`excluded.description`,
        raw: sql`excluded.raw`,
        updatedAt: sql`excluded.updated_at`,
      },
      // Страховка tenant-изоляции: чужую строку с тем же account_id не трогаем.
      setWhere: eq(ozonAccrualTypes.tenantId, ctx.tenantId),
    });
  return values.length;
}

/**
 * sku → offer_id (артикул) по каталогу unit_products арендатора. Строки этого
 * аккаунта приоритетнее строк без аккаунта. Чужие магазины исключены.
 */
export async function loadOzonOfferIdBySku(ctx: UpsertContext): Promise<Map<string, string>> {
  const rows = await db
    .select({
      sku: unitProducts.sku,
      article: unitProducts.article,
      accountId: unitProducts.marketplaceAccountId,
    })
    .from(unitProducts)
    .where(and(
      eq(unitProducts.tenantId, ctx.tenantId), eq(unitProducts.marketplace, 'ozon'),
      or(eq(unitProducts.marketplaceAccountId, ctx.accountId), isNull(unitProducts.marketplaceAccountId)),
    ));
  const out = new Map<string, string>();
  const fromThisAccount = new Set<string>();
  for (const r of rows) {
    const sku = r.sku?.trim();
    const article = r.article?.trim();
    if (!sku || !article) continue;
    const own = r.accountId === ctx.accountId;
    if (own) {
      out.set(sku, article);
      fromThisAccount.add(sku);
    } else if (!fromThisAccount.has(sku) && !out.has(sku)) {
      out.set(sku, article);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Turnover update — merge in metadata of unit_products
// ---------------------------------------------------------------------------

export async function updateTurnoverForProduct(
  ctx: UpsertContext,
  row: TurnoverRow,
): Promise<void> {
  if (!row.item_code) return;
  await db
    .update(unitProducts)
    .set({
      metadata: sql`unit_products.metadata || ${JSON.stringify({
        turnoverDays: row.turnover ?? null,
        turnoverIdc: row.idc ?? null,
        turnoverCurrentStock: row.current_stock ?? null,
        turnoverSyncedAt: new Date().toISOString(),
      })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(unitProducts.tenantId, ctx.tenantId),
        eq(unitProducts.marketplace, 'ozon'),
        eq(unitProducts.marketplaceAccountId, ctx.accountId),
        eq(unitProducts.article, row.item_code),
      ),
    );
}
