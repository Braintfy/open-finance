// PURPOSE: Аналитика Ozon по товарам. Реализация, отправления и расходы считаются раздельно.
import { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { averageBuyerPrice, productKey } from '@/lib/metrics/ozon-sales';
import type { OzonQueryPeriod } from './query-period';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import {
  marketplaceAccounts,
  ozonOrders,
  ozonTransactions,
  ozonPerfSkuStats,
  ozonAnalyticsDaily,
} from '@/lib/db/schema/marketplaces';
import type { OzonAnalyticsRow } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { getOzonAdsTotals, type OzonAdsSource } from '@/lib/marketplaces/ozon/ads-totals';
export type OzonAnalyticsResponse = {
  ok: true;
  rows: OzonAnalyticsRow[];
  coverage: Awaited<ReturnType<typeof getOzonSales>>['coverage'] & {
    unmatched: number;
    missingCosts: number;
  };
  totals: {
    revenueRub: number;
    soldUnits: number;
    refundsRub: number;
    afterRefundsRub: number;
    averagePriceRub: number | null;
    /** Суммарный расход на рекламу (CPC per-SKU + CPO агрегат по магазину). */
    adsRub: number;
    /** CPC/CPM per-SKU расход (из ozon_perf_sku_stats). */
    adsCpcRub: number;
    /** CPO расход (из ozon_perf_cpo_daily). Агрегат по магазину, не разносится по SKU. */
    adsCpoRub: number;
    delivered: number;
    /** Активные отправления FBO. */
    deliveredFbo: number;
    /** Активные отправления FBS. */
    deliveredFbs: number;
    cancelled: number;
    returned: number;
    drrPct: number | null;
    productsWithSales: number;
  };
  period: OzonQueryPeriod;
  adsSource: OzonAdsSource;
  /** Источник счётчиков отмен и возвратов: 'analytics-api' = ozon_analytics_daily, 'orders-fallback' = ozon_orders. */
  ordersSource: 'analytics-api' | 'orders-fallback';
  /** Есть CPO расход в периоде (влияет на UI бейдж ≅). */
  hasCpoExpense: boolean;
  reconciliationGapPct: number | null;
  expenseByAdvType: Array<{ advObjectType: string | null; adsRub: number }>;
};

const ADS_FILTER_SQL = sql`(
  lower(operation_type) LIKE '%promot%'
  OR lower(operation_type) LIKE '%advertis%'
  OR lower(operation_type) LIKE '%marketing%'
)`;

export async function getProductAnalytics(
  tenantId: string,
  accountId: string | null,
  resolvedPeriod: OzonQueryPeriod,
): Promise<OzonAnalyticsResponse> {
  const { fromDate, toDateExclusive } = resolvedPeriod;

  const fromMs = new Date(fromDate + 'T00:00:00Z').getTime();
  const toExMs = new Date(toDateExclusive + 'T00:00:00Z').getTime();
  const periodDays = Math.max(1, Math.round((toExMs - fromMs) / (24 * 3600 * 1000)));

  const now = new Date();
  // В текущем `period` qty_delivered = 0 — типично для коротких окон 7d
  // на товарах с медленным оборотом. См. поле daysOfStockFallback30d.
  const fallbackWindowDays = 30;
  const fallbackFromIso = new Date(
    now.getTime() - fallbackWindowDays * 24 * 3600 * 1000,
  ).toISOString();
  const fallbackToIso = now.toISOString();

  const accountCondOrders = accountId ? sql`AND o.account_id = ${accountId}` : sql``;
  const accountCondTx = accountId ? sql`AND tx.account_id = ${accountId}` : sql``;
  const accountCondPerf = accountId ? sql`AND ps.account_id = ${accountId}` : sql``;
  const accountCondAnalytics = accountId ? sql`AND ad.account_id = ${accountId}` : sql``;
  const accountCondUp = accountId
    ? sql`AND ${unitProducts.marketplaceAccountId} = ${accountId}`
    : sql``;

  const range = { tenantId, accountId, fromDate, toDateExclusive };
  const [sales, adsTotals] = await Promise.all([getOzonSales(range), getOzonAdsTotals(range)]);
  const cpoTotalRub = adsTotals.breakdown.cpoRub;
  const complete =
    sales.coverage.days === sales.coverage.requested && sales.coverage.rejected === 0;
  const comparable = complete && adsTotals.adsSource !== 'none';
  const adsSource = adsTotals.adsSource;

  // Определяем источник рекламных данных per-SKU: perf_sku_stats → transactions.
  type AdsCheckRow = { cnt: number };
  const perfCheck = await db.execute<AdsCheckRow>(sql`
      SELECT COUNT(*)::int AS cnt FROM ${ozonPerfSkuStats} ps
      WHERE ps.tenant_id = ${tenantId}
        ${accountCondPerf}
        AND ps.date >= ${fromDate}::date
        AND ps.date < ${toDateExclusive}::date
      LIMIT 1
    `);
  const perfCheckRows: AdsCheckRow[] = Array.isArray(perfCheck)
    ? (perfCheck as AdsCheckRow[])
    : ((perfCheck as unknown as { rows: AdsCheckRow[] }).rows ?? []);
  const hasPerfData = (perfCheckRows[0]?.cnt ?? 0) > 0;

  // Определяем источник счётчиков отмен и возвратов: ozon_analytics_daily (primary, после v0.18.13) →
  // ozon_orders (legacy fallback). Если новой таблицы пока нет/пустая — используем старый CTE.
  const analyticsCheck = await db.execute<AdsCheckRow>(sql`
      SELECT COUNT(*)::int AS cnt FROM ${ozonAnalyticsDaily} ad
      JOIN ${marketplaceAccounts} ma ON ma.tenant_id = ad.tenant_id AND ma.id = ad.account_id
      WHERE ad.tenant_id = ${tenantId} AND ma.company_info->>'_analyticsTier' = 'premium-plus'
        ${accountCondAnalytics}
        AND ad.date >= ${fromDate}::date
        AND ad.date < ${toDateExclusive}::date
      LIMIT 1
    `);
  const analyticsCheckRows: AdsCheckRow[] = Array.isArray(analyticsCheck)
    ? (analyticsCheck as AdsCheckRow[])
    : ((analyticsCheck as unknown as { rows: AdsCheckRow[] }).rows ?? []);
  const hasAnalyticsData = (analyticsCheckRows[0]?.cnt ?? 0) > 0;
  const ordersSource: 'analytics-api' | 'orders-fallback' = hasAnalyticsData
    ? 'analytics-api'
    : 'orders-fallback';

  // CTE для рекламных данных зависит от источника.
  const adsCte = hasPerfData
    ? sql`
      agg_ads AS (
        SELECT
          ps.account_id, ps.sku,
          MIN(ps.raw->>'offer_id') FILTER (WHERE COALESCE(ps.raw->>'offer_id', '') <> '') AS offer_id,
          MIN(ps.raw->>'Артикул') FILTER (WHERE COALESCE(ps.raw->>'Артикул', '') <> '') AS article_raw,
          SUM(ps.expense_kopecks) AS ads_kopecks,
          SUM(ps.views) AS perf_views,
          SUM(ps.clicks) AS perf_clicks,
          SUM(ps.cart_adds) AS perf_cart_adds
        FROM ${ozonPerfSkuStats} ps
        WHERE ps.tenant_id = ${tenantId}
          ${accountCondPerf}
          AND ps.date >= ${fromDate}::date
          AND ps.date < ${toDateExclusive}::date
        GROUP BY ps.account_id, ps.sku
      )`
    : sql`
      agg_ads AS (
        SELECT
          tx.account_id, tx.sku,
          NULL::text AS offer_id,
          NULL::text AS article_raw,
          SUM(ABS(tx.amount_kopecks)) AS ads_kopecks,
          0::bigint AS perf_views,
          0::bigint AS perf_clicks,
          0::bigint AS perf_cart_adds
        FROM ${ozonTransactions} tx
        WHERE tx.tenant_id = ${tenantId}
          ${accountCondTx}
          AND tx.operation_date >= ${fromDate}::timestamp
          AND tx.operation_date < ${toDateExclusive}::timestamp
          AND tx.sku IS NOT NULL
          AND ${ADS_FILTER_SQL}
        GROUP BY tx.account_id, tx.sku
      )`;

  // CTE для per-SKU рекламы (views/clicks/CPC) — отдельно от store-total.

  type Raw = {
    account_id: string;
    productId: string;
    article: string | null;
    sku: string | null;
    name: string;
    primary_image: string | null;
    stock_marketplace: number;
    stock_own: number;
    price_kopecks: number;
    cost_kopecks: number;
    turnover_days_meta: number | string | null;
    delivered: number;
    delivered_fbo: number | string;
    delivered_fbs: number | string;
    cancelled: number;
    returned: number;
    qty_delivered: number | string;
    qty_30d: number | string;
    ads_kopecks: number | string;
    perf_views: number | string;
    perf_clicks: number | string;
    perf_cart_adds: number | string;
  };

  // Postgres хранит время оформления отправления в UTC без зоны.
  // Для границ календарных дней используем московскую полночь.
  const ordersCte = sql`
      order_items AS (
        SELECT o.account_id, o.id, o.scheme, it->>'offerId' AS offer_id,
          COALESCE(NULLIF(it->>'quantity','')::int, 0) AS qty,
          (o.cancelled_at IS NOT NULL OR lower(o.status) LIKE '%cancel%') AS cancelled,
          (o.returned_at IS NOT NULL OR lower(o.status) LIKE '%return%') AS returned,
          o.order_created_at >= ${fromDate}::timestamp - interval '3 hours'
            AND o.order_created_at < ${toDateExclusive}::timestamp - interval '3 hours' AS in_period,
          o.order_created_at >= ${fallbackFromIso}::timestamp
            AND o.order_created_at < ${fallbackToIso}::timestamp AS recent
        FROM ${ozonOrders} o
        CROSS JOIN LATERAL jsonb_array_elements(o.items) it
        WHERE o.tenant_id = ${tenantId} ${accountCondOrders}
          AND o.order_created_at >= LEAST(${fromDate}::timestamp - interval '3 hours', ${fallbackFromIso}::timestamp)
          AND o.order_created_at < GREATEST(${toDateExclusive}::timestamp - interval '3 hours', ${fallbackToIso}::timestamp)
      ),
      scheme AS (
        SELECT account_id, offer_id,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND NOT cancelled AND NOT returned AND scheme = 'fbo') AS delivered_fbo,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND NOT cancelled AND NOT returned AND scheme = 'fbs') AS delivered_fbs,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND cancelled) AS cancelled,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND returned) AS returned,
          SUM(qty) FILTER (WHERE in_period AND NOT cancelled AND NOT returned) AS qty_active,
          SUM(qty) FILTER (WHERE recent AND NOT cancelled AND NOT returned) AS qty_30d
        FROM order_items GROUP BY account_id, offer_id
      ),
      movements AS (
        SELECT ad.account_id, ad.sku, SUM(ad.cancellations) AS cancelled, SUM(ad.returns) AS returned
        FROM ${ozonAnalyticsDaily} ad
        JOIN ${marketplaceAccounts} ma ON ma.tenant_id = ad.tenant_id AND ma.id = ad.account_id
        WHERE ad.tenant_id = ${tenantId} ${accountCondAnalytics}
          AND ad.date >= ${fromDate}::date AND ad.date < ${toDateExclusive}::date
          AND ma.company_info->>'_analyticsTier' = 'premium-plus'
        GROUP BY ad.account_id, ad.sku
      )`;

  const rawResult = await db.execute<Raw>(sql`
      WITH ${ordersCte}, ${adsCte}
      SELECT
        ${unitProducts.marketplaceAccountId} AS account_id,
        ${unitProducts.id}::text AS "productId",
        ${unitProducts.article} AS article,
        ${unitProducts.sku} AS sku,
        ${unitProducts.name} AS name,
        (${unitProducts.metadata}->>'primaryImage') AS primary_image,
        ${unitProducts.stockMarketplace} AS stock_marketplace,
        ${unitProducts.stockOwn} AS stock_own,
        ${unitProducts.priceKopecks} AS price_kopecks,
        ${unitProducts.costKopecks} AS cost_kopecks,
        (${unitProducts.metadata}->>'turnoverDays')::numeric AS turnover_days_meta,
        (COALESCE(sch.delivered_fbo, 0) + COALESCE(sch.delivered_fbs, 0))::int AS delivered,
        COALESCE(sch.delivered_fbo, 0)::int AS delivered_fbo,
        COALESCE(sch.delivered_fbs, 0)::int AS delivered_fbs,
        COALESCE(mv.cancelled, sch.cancelled, 0) AS cancelled,
        COALESCE(mv.returned, sch.returned, 0) AS returned,
        COALESCE(sch.qty_active, 0) AS qty_delivered,
        COALESCE(sch.qty_30d, 0) AS qty_30d,
        COALESCE(ad.ads_kopecks, 0) AS ads_kopecks,
        COALESCE(ad.perf_views, 0) AS perf_views,
        COALESCE(ad.perf_clicks, 0) AS perf_clicks,
        COALESCE(ad.perf_cart_adds, 0) AS perf_cart_adds
      FROM ${unitProducts}
      LEFT JOIN movements mv ON mv.account_id = ${unitProducts.marketplaceAccountId} AND mv.sku = ${unitProducts.sku}
      LEFT JOIN scheme sch ON sch.account_id = ${unitProducts.marketplaceAccountId} AND sch.offer_id = ${unitProducts.article}
      LEFT JOIN LATERAL (
        SELECT
          SUM(ad.ads_kopecks) AS ads_kopecks,
          SUM(ad.perf_views) AS perf_views,
          SUM(ad.perf_clicks) AS perf_clicks,
          SUM(ad.perf_cart_adds) AS perf_cart_adds
        FROM agg_ads ad
        WHERE ad.account_id = ${unitProducts.marketplaceAccountId} AND (
          -- 5 match-ключей покрывают: новые записи (sku = реальный Ozon SKU),
          -- legacy (sku = product_id), backfilled (metadata.ozonSku), CPC-стейдж
          -- (offer_id и article_raw в raw).
          ad.sku = ${unitProducts.sku}
          OR ad.sku = (${unitProducts.metadata}->>'productId')
          OR ad.sku = (${unitProducts.metadata}->>'ozonSku')
          OR ad.offer_id = ${unitProducts.article}
          OR ad.article_raw = ${unitProducts.article})
      ) ad ON TRUE
      WHERE ${unitProducts.tenantId} = ${tenantId}
        AND ${unitProducts.marketplace} = 'ozon'
        ${accountCondUp}
      ORDER BY name ASC, ${unitProducts.id}
    `);

  // Drizzle's db.execute может возвращать массив или { rows: [] }.
  const aggregateRows: Raw[] = Array.isArray(rawResult)
    ? (rawResult as Raw[])
    : ((rawResult as unknown as { rows: Raw[] }).rows ?? []);

  // Сначала собираем CPC per-SKU rows и totalRevenue — это нужно для распределения CPO.
  type Intermediate = {
    productId: string;
    article: string | null;
    sku: string | null;
    name: string;
    primaryImage: string | null;
    stockMarketplace: number;
    stockOwn: number;
    priceRub: number;
    sellerPriceRub: number;
    soldUnits: number;
    refundsRub: number;
    costRub: number;
    delivered: number;
    deliveredFbo: number;
    deliveredFbs: number;
    cancelled: number;
    returned: number;
    qtyDelivered: number;
    revenueRub: number;
    adsCpcRub: number;
    buyoutPct: number | null;
    daysOfStock: number | null;
    daysOfStockOzon: number | null;
    daysOfStockFallback30d: number | null;
    views: number;
    clicks: number;
    cartAdds: number;
  };

  const matched = new Set<string>();
  const counts = new Map<string, number>();
  for (const r of aggregateRows) {
    const key = productKey(r.account_id, r.sku ?? '');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const intermediate: Intermediate[] = aggregateRows.map((r) => {
    const key = productKey(r.account_id, r.sku ?? '');
    // Не дублируем оплату при неоднозначной привязке SKU.
    const sale = counts.get(key) === 1 ? sales.byProduct.get(key) : undefined;
    if (sale) matched.add(key);
    const revenueRub = (sale?.gross ?? 0) / 100;
    const adsCpcRub = Number(r.ads_kopecks ?? 0) / 100;
    const delivered = Number(r.delivered ?? 0);
    const cancelled = Number(r.cancelled ?? 0);
    const returned = Number(r.returned ?? 0);
    const totalOrders = delivered + cancelled + returned;
    const buyoutPct = totalOrders >= 5 ? (delivered / totalOrders) * 100 : null;
    const stockTotal = Number(r.stock_marketplace ?? 0) + Number(r.stock_own ?? 0);
    const qtyDelivered = Number(r.qty_delivered ?? 0);
    const velocity = qtyDelivered > 0 ? qtyDelivered / periodDays : 0;
    const daysOfStock = velocity > 0 ? Math.round((stockTotal / velocity) * 10) / 10 : null;
    // Ozon Turnover: дни, как считает сам Ozon в Seller-кабинете
    // (`/v1/analytics/turnover/stocks`). Может быть null если sync turnover
    // не запускался или товар не покрыт.
    const daysOfStockOzonRaw = r.turnover_days_meta;
    const daysOfStockOzon =
      daysOfStockOzonRaw !== null && daysOfStockOzonRaw !== undefined
        ? Number(daysOfStockOzonRaw)
        : null;
    // 30-day velocity fallback: на узких окнах (7d) обычно нет продаж →
    // velocity = 0 → daysOfStock = null. Считаем по средней за 30 дней.
    const qty30d = Number(r.qty_30d ?? 0);
    const velocity30d = qty30d > 0 ? qty30d / fallbackWindowDays : 0;
    const daysOfStockFallback30d =
      velocity30d > 0 && stockTotal > 0 ? Math.round((stockTotal / velocity30d) * 10) / 10 : null;

    const sellerPriceRub = Number(r.price_kopecks ?? 0) / 100;

    return {
      productId: r.productId,
      article: r.article,
      sku: r.sku,
      name: r.name,
      primaryImage: r.primary_image ?? null,
      stockMarketplace: Number(r.stock_marketplace ?? 0),
      stockOwn: Number(r.stock_own ?? 0),
      priceRub: sale ? (averageBuyerPrice(sale) ?? 0) : 0,
      sellerPriceRub,
      soldUnits: sale?.units ?? 0,
      refundsRub: (sale?.refunds ?? 0) / 100,
      costRub: Number(r.cost_kopecks ?? 0) / 100,
      delivered,
      deliveredFbo: Number(r.delivered_fbo ?? 0),
      deliveredFbs: Number(r.delivered_fbs ?? 0),
      cancelled,
      returned,
      qtyDelivered,
      revenueRub,
      adsCpcRub,
      buyoutPct,
      daysOfStock,
      daysOfStockOzon: Number.isFinite(daysOfStockOzon as number) ? daysOfStockOzon : null,
      daysOfStockFallback30d,
      views: Number(r.perf_views ?? 0),
      clicks: Number(r.perf_clicks ?? 0),
      cartAdds: Number(r.perf_cart_adds ?? 0),
    };
  });

  intermediate.sort((a, b) => b.revenueRub - a.revenueRub);
  // Распределяем CPO по SKU пропорционально выручке.
  // Если выручки нет (productsWithSales=0) — CPO не разносится (остаётся в totals).
  const totalRevenueForAlloc = sales.total.gross / 100;
  const hasCpoExpense = cpoTotalRub > 0;

  const rows: OzonAnalyticsRow[] = intermediate.map((r) => {
    const adsCpoAllocRub =
      complete && hasCpoExpense && totalRevenueForAlloc > 0 && r.revenueRub > 0
        ? cpoTotalRub * (r.revenueRub / totalRevenueForAlloc)
        : 0;
    const adsRub = r.adsCpcRub + adsCpoAllocRub;
    const drrPct =
      comparable && r.revenueRub > 0 && adsRub > 0 ? (adsRub / r.revenueRub) * 100 : null;
    return {
      productId: r.productId,
      article: r.article,
      sku: r.sku,
      name: r.name,
      primaryImage: r.primaryImage,
      stockMarketplace: r.stockMarketplace,
      stockOwn: r.stockOwn,
      priceRub: r.priceRub,
      sellerPriceRub: r.sellerPriceRub,
      soldUnits: r.soldUnits,
      refundsRub: r.refundsRub,
      costRub: r.costRub,
      delivered: r.delivered,
      deliveredFbo: r.deliveredFbo,
      deliveredFbs: r.deliveredFbs,
      cancelled: r.cancelled,
      returned: r.returned,
      qtyDelivered: r.qtyDelivered,
      revenueRub: r.revenueRub,
      adsRub,
      adsCpcRub: r.adsCpcRub,
      adsCpoAllocRub,
      adsHasCpo: adsCpoAllocRub > 0,
      drrPct,
      buyoutPct: r.buyoutPct,
      daysOfStock: r.daysOfStock,
      daysOfStockOzon: r.daysOfStockOzon,
      daysOfStockFallback30d: r.daysOfStockFallback30d,
      views: r.views,
      clicks: r.clicks,
      cartAdds: r.cartAdds,
    };
  });

  const totals = rows.reduce(
    (acc, r) => {
      acc.delivered += r.delivered;
      acc.deliveredFbo += r.deliveredFbo;
      acc.deliveredFbs += r.deliveredFbs;
      acc.cancelled += r.cancelled;
      acc.returned += r.returned;
      if (r.soldUnits > 0) acc.productsWithSales += 1;
      return acc;
    },
    {
      revenueRub: sales.total.gross / 100,
      refundsRub: sales.total.refunds / 100,
      afterRefundsRub: (sales.total.gross - sales.total.refunds) / 100,
      soldUnits: sales.total.units,
      averagePriceRub: averageBuyerPrice(sales.total),
      adsRub: 0,
      adsCpcRub: adsTotals.breakdown.cpcRub,
      adsCpoRub: 0,
      delivered: 0,
      deliveredFbo: 0,
      deliveredFbs: 0,
      cancelled: 0,
      returned: 0,
      drrPct: null as number | null,
      productsWithSales: 0,
    },
  );
  totals.adsCpoRub = cpoTotalRub;
  totals.adsRub = adsTotals.adsRub;
  totals.drrPct =
    comparable && totals.revenueRub > 0 ? (totals.adsRub / totals.revenueRub) * 100 : null;

  const payload: OzonAnalyticsResponse = {
    ok: true,
    rows,
    totals,
    coverage: {
      ...sales.coverage,
      unmatched: sales.byProduct.size - matched.size,
      missingCosts: rows.filter((r) => r.soldUnits > 0 && r.costRub <= 0).length,
    },
    period: resolvedPeriod,
    adsSource,
    ordersSource,
    hasCpoExpense,
    reconciliationGapPct: adsTotals.reconciliationGapPct,
    expenseByAdvType: adsTotals.expenseByAdvType,
  };

  return payload;
}
