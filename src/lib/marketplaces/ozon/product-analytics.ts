// PURPOSE: Аналитика Ozon по товарам. Реализация, отправления и расходы считаются раздельно.
import { getCostOfSales } from '@/lib/stock/cost-of-sales';
import { linkParts, priceForParts } from '@/lib/stock/cost-catalog';
import { moscowDateString } from './sync/perf-period';
import { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { averageBuyerPrice, productKey } from '@/lib/metrics/ozon-sales';
import { getPreviousOzonQueryPeriod, type OzonQueryPeriod } from './query-period';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import { ozonOrders } from '@/lib/db/schema/marketplaces';
import { analyticsAccountIds, performanceSkuRows } from './analytics-scope';
import { periodMeasures } from './analytics-summary';
import { attributeAds, distributeCpo, type SkuAdRow } from './product-attribution';
import type { OzonAnalyticsRow } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { getOzonAdsTotals, type OzonAdsSource } from '@/lib/marketplaces/ozon/ads-totals';
export type OzonAnalyticsResponse = {
  ok: true;
  rows: OzonAnalyticsRow[];
  previous?: { revenueRub: number | null; adsRub: number | null; delivered: number };
  coverage: ReturnType<typeof periodMeasures>['coverage'] & {
    unmatchedAdsRub: number;
    unmatched: number;
    missingCosts: number;
    costs?: Awaited<ReturnType<typeof getCostOfSales>>['summary'];
    missingCpcDays: number;
    productAdsComplete: boolean;
    cpoAllocated: boolean;
  };
  totals: {
    revenueRub: number;
    soldUnits: number;
    refundsRub: number;
    afterRefundsRub: number;
    returnedUnits: number;
    adsMoneyRub: number;
    adsBonusRub: number;
    splitGapRub: number | null;
    correctionRub: number;
    residualRub: number | null;
    absoluteResidualRub: number | null;
    splitGapDays: number;
    averagePriceRub: number | null;
    /** Итог дневных расходов магазина с отдельным контролем полноты. */
    adsRub: number;
    /** CPC/CPM per-SKU расход (из ozon_perf_sku_stats). */
    adsCpcRub: number;
    /** CPO по отчёту магазина. По товарам распределяется как оценка. */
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
  /** Both the individual rows and the total refer to posting statuses by creation date. */
  ordersSource: 'orders-fallback';
  /** Есть CPO расход в периоде (влияет на UI бейдж ≅). */
  hasCpoExpense: boolean;
  reconciliationGapPct: number | null;
  expenseByAdvType: Array<{ advObjectType: string | null; adsRub: number }>;
};

export async function getProductAnalytics(
  tenantId: string,
  accountId: string | null,
  resolvedPeriod: OzonQueryPeriod,
  includePrevious = false,
): Promise<OzonAnalyticsResponse> {
  return db.transaction((tx) => readProductAnalytics(tx, tenantId, accountId, resolvedPeriod, includePrevious), {
    isolationLevel: 'repeatable read', accessMode: 'read only',
  });
}

async function readProductAnalytics(
  tx: Pick<typeof db, 'execute'>, tenantId: string, accountId: string | null, resolvedPeriod: OzonQueryPeriod,
  includePrevious: boolean,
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

  const eligible = analyticsAccountIds(tenantId, accountId);
  const range = { tenantId, accountId, fromDate, toDateExclusive };
  const orderScope = sql`o.tenant_id = ${tenantId} AND o.account_id IN (${eligible})`;
  const ordered = ({ fromDate, toDateExclusive }: OzonQueryPeriod) => sql`o.order_created_at >= ${fromDate}::timestamp - interval '3 hours'
    AND o.order_created_at < ${toDateExclusive}::timestamp - interval '3 hours'`;
  const inPeriod = ordered(resolvedPeriod);
  const cancelled = sql`(o.cancelled_at IS NOT NULL OR lower(o.status) LIKE '%cancel%')`;
  const returned = sql`(o.returned_at IS NOT NULL OR lower(o.status) LIKE '%return%')`;
  const adRows = performanceSkuRows(sql`s.tenant_id = ${tenantId} AND s.account_id IN (${eligible})
    AND s.date >= ${fromDate}::date AND s.date < ${toDateExclusive}::date`);

  type Raw = {
    legacy_sku: string | null;
    legacy_id: string | null;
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
  };

  // Postgres хранит время оформления отправления в UTC без зоны.
  // Для границ календарных дней используем московскую полночь.
  const ordersCte = sql`
      order_items AS (
        SELECT o.account_id, o.id, lower(o.scheme) AS scheme, coalesce(it->>'offerId', it->>'offer_id') AS offer_id,
          COALESCE(NULLIF(it->>'quantity','')::int, 0) AS qty,
          ${cancelled} AS cancelled,
          ${returned} AS returned,
          ${inPeriod} AS in_period,
          o.order_created_at >= ${fallbackFromIso}::timestamp
            AND o.order_created_at < ${fallbackToIso}::timestamp AS recent
        FROM ${ozonOrders} o
        CROSS JOIN LATERAL jsonb_array_elements(o.items) it
        WHERE ${orderScope}
          AND ((${inPeriod}) OR (o.order_created_at >= ${fallbackFromIso}::timestamp
            AND o.order_created_at < ${fallbackToIso}::timestamp))
      ),
      scheme AS (
        SELECT account_id, offer_id,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND NOT cancelled AND NOT returned AND scheme = 'fbo') AS delivered_fbo,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND NOT cancelled AND NOT returned AND scheme = 'fbs') AS delivered_fbs,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND cancelled) AS cancelled,
          COUNT(DISTINCT id) FILTER (WHERE in_period AND returned AND NOT cancelled) AS returned,
          SUM(qty) FILTER (WHERE in_period AND NOT cancelled AND NOT returned) AS qty_active,
          SUM(qty) FILTER (WHERE recent AND NOT cancelled AND NOT returned) AS qty_30d
        FROM order_items GROUP BY account_id, offer_id
      )`;

  // One row in ozon_orders is one posting, including a multi-SKU basket.
  const postingCounts = (p: OzonQueryPeriod) => tx.execute<{ fbo: number; fbs: number; cancelled: number; returned: number }>(sql`
      SELECT count(*) FILTER (WHERE lower(o.scheme)='fbo' AND NOT ${cancelled} AND NOT ${returned})::int AS fbo,
        count(*) FILTER (WHERE lower(o.scheme)='fbs' AND NOT ${cancelled} AND NOT ${returned})::int AS fbs,
        count(*) FILTER (WHERE ${cancelled})::int AS cancelled,
        count(*) FILTER (WHERE ${returned} AND NOT ${cancelled})::int AS returned
      FROM ${ozonOrders} o WHERE ${orderScope} AND ${ordered(p)}
    `);

  const [sales, adsTotals, active, ads, aggregateRows] = await Promise.all([
    getOzonSales(range, tx),
    getOzonAdsTotals(range, tx),
    postingCounts(resolvedPeriod),
    tx.execute<SkuAdRow>(sql`
      SELECT ps.account_id, ps.sku, nullif(ps.raw->>'offer_id','') AS offer_id,
        nullif(ps.raw->>'Артикул','') AS article_raw,
        SUM(ps.expense_kopecks) AS ads_kopecks, SUM(ps.views) AS perf_views,
        SUM(ps.clicks) AS perf_clicks, SUM(ps.cart_adds) AS perf_cart_adds
      FROM ${adRows} ps GROUP BY 1, 2, 3, 4
    `),
    tx.execute<Raw>(sql`
      WITH ${ordersCte}
      SELECT
        (${unitProducts.metadata}->>'ozonSku') AS legacy_sku,
        (${unitProducts.metadata}->>'productId') AS legacy_id,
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
        COALESCE(sch.cancelled, 0) AS cancelled,
        COALESCE(sch.returned, 0) AS returned,
        COALESCE(sch.qty_active, 0) AS qty_delivered,
        COALESCE(sch.qty_30d, 0) AS qty_30d
      FROM ${unitProducts}
      LEFT JOIN scheme sch ON sch.account_id = ${unitProducts.marketplaceAccountId} AND sch.offer_id = ${unitProducts.article}
      WHERE ${unitProducts.tenantId} = ${tenantId}
        AND ${unitProducts.marketplace} = 'ozon'
        AND ${unitProducts.marketplaceAccountId} IN (${eligible})
      ORDER BY name ASC, ${unitProducts.id}
    `),
  ]);
  const costs = await getCostOfSales(tenantId, sales, tx);
  const today = moscowDateString(new Date());
  const { coverage, kpi } = periodMeasures(resolvedPeriod, sales, adsTotals);
  const { comparable } = coverage;
  const { missingCpcDays } = adsTotals.breakdown;
  const assigned = attributeAds(aggregateRows, ads);
  const cpo = coverage.salesComplete ? distributeCpo(adsTotals.perAccountCpo, sales.byProduct) : new Map<string, number>();
  const hasCpoExpense = [...adsTotals.perAccountCpo.values()].some((value) => value !== 0);
  const matched = new Set<string>();
  const counts = new Map<string, number>();
  for (const r of aggregateRows) {
    const key = productKey(r.account_id, r.sku ?? '');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let linkedAds = 0;
  const rows: OzonAnalyticsRow[] = aggregateRows.map((r) => {
    const key = productKey(r.account_id, r.sku ?? '');
    // Не дублируем оплату при неоднозначной привязке SKU.
    const selected = costs.catalog.bySku.get(key);
    const unique = counts.get(key) === 1 || (selected?.primary && !selected.ambiguous && selected.unitId === r.productId);
    const sale = unique ? sales.byProduct.get(key) : undefined;
    if (sale) matched.add(key);
    const book = sale ? costs.byProduct.get(key) : null;
    const link = unique ? selected : undefined;
    const current = link ? priceForParts(costs.catalog, linkParts(link, today), today).kopecks : null;
    const reliable = coverage.salesComplete && (unique || !sales.byProduct.has(key) || (selected?.primary && !selected.ambiguous));
    const net = book ? book.net : sale ? null : 0;
    const revenueRub = (sale?.gross ?? 0) / 100;
    const direct = assigned.get(r.productId);
    const cpcKopecks = direct?.spend ?? 0;
    const cpoKopecks = sale ? cpo.get(key) ?? 0 : 0;
    const adsRub = (cpcKopecks + cpoKopecks) / 100;
    linkedAds += cpcKopecks + cpoKopecks;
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
      returnedUnits: sale?.returnedUnits ?? 0,
      afterRefundsRub: ((sale?.gross ?? 0) - (sale?.refunds ?? 0)) / 100,
      costRub: (link ? current ?? 0 : Number(r.cost_kopecks ?? 0)) / 100,
      currentCostKnown: link ? current !== null : Number(r.cost_kopecks ?? 0) > 0,
      costOfSalesRub: reliable && net !== null ? net / 100 : null,
      soldCostRub: reliable && book && net !== null ? book.sold / 100 : null,
      costBasis: book?.basis ?? null,
      delivered,
      deliveredFbo: Number(r.delivered_fbo ?? 0),
      deliveredFbs: Number(r.delivered_fbs ?? 0),
      cancelled,
      returned,
      qtyDelivered,
      revenueRub,
      adsCpcRub: cpcKopecks / 100,
      adsCpoAllocRub: cpoKopecks / 100,
      adsRub,
      adsHasCpo: cpoKopecks > 0,
      drrPct: comparable && revenueRub > 0 ? (adsRub / revenueRub) * 100 : null,
      buyoutPct,
      daysOfStock,
      daysOfStockOzon: Number.isFinite(daysOfStockOzon as number) ? daysOfStockOzon : null,
      daysOfStockFallback30d,
      views: direct?.views ?? 0,
      clicks: direct?.clicks ?? 0,
      cartAdds: direct?.cartAdds ?? 0,
    };
  });
  rows.sort((a, b) => b.revenueRub - a.revenueRub);
  const ad = adsTotals.breakdown;
  const unmatchedAdsRub = (Math.round(ad.cpcRub * 100) + Math.round(ad.cpoRub * 100) - linkedAds) / 100;
  const unmatched = sales.byProduct.size - matched.size;
  const cpoAllocated = !hasCpoExpense || (coverage.salesComplete && !unmatched &&
    [...adsTotals.perAccountCpo].every(([id, charge]) => charge === 0 ||
      [...cpo].some(([key, amount]) => key.startsWith(id + ':') && amount !== 0)));
  const productAdsComplete = coverage.adsComplete && !missingCpcDays && unmatchedAdsRub === 0 &&
    ad.absoluteResidualRub === 0 && cpoAllocated;
  for (const row of rows) {
    row.salesComplete = coverage.salesComplete && !unmatched;
    row.adsComplete = productAdsComplete;
    row.cpoAllocated = cpoAllocated;
    if (!row.salesComplete || !productAdsComplete) row.drrPct = null;
  }
  const payload: OzonAnalyticsResponse = {
    ok: true,
    rows,
    totals: {
      revenueRub: kpi.revenueRub,
      refundsRub: kpi.refundsRub,
      afterRefundsRub: kpi.afterRefundsRub,
      returnedUnits: kpi.returnedUnits,
      soldUnits: kpi.orders,
      averagePriceRub: kpi.aovRub,
      adsRub: kpi.adsRub,
      adsCpcRub: ad.cpcRub,
      adsCpoRub: ad.cpoRub,
      adsMoneyRub: ad.moneyRub,
      adsBonusRub: ad.bonusRub,
      splitGapRub: ad.splitGapRub,
      correctionRub: ad.correctionRub,
      residualRub: ad.residualRub,
      absoluteResidualRub: ad.absoluteResidualRub,
      splitGapDays: ad.splitGapDays,
      delivered: active[0].fbo + active[0].fbs,
      deliveredFbo: active[0].fbo,
      deliveredFbs: active[0].fbs,
      cancelled: active[0].cancelled,
      returned: active[0].returned,
      drrPct: kpi.drrPct,
      productsWithSales: rows.filter((r) => r.soldUnits > 0).length,
    },
    coverage: {
      ...coverage,
      unmatchedAdsRub, unmatched, missingCpcDays, productAdsComplete, cpoAllocated,
      missingCosts: costs.summary.missing,
      costs: costs.summary,
    },
    period: resolvedPeriod,
    adsSource: adsTotals.adsSource,
    ordersSource: 'orders-fallback',
    hasCpoExpense,
    reconciliationGapPct: adsTotals.reconciliationGapPct,
    expenseByAdvType: adsTotals.expenseByAdvType,
  };

  if (includePrevious) {
    // Linked cells need the previous totals, never a second copy of the product catalogue.
    const prev = getPreviousOzonQueryPeriod(resolvedPeriod);
    const scope = { tenantId, accountId, ...prev };
    const [previousSales, previousAds, postings] = await Promise.all([
      getOzonSales(scope, tx), getOzonAdsTotals(scope, tx), postingCounts(prev),
    ]);
    const previous = periodMeasures(prev, previousSales, previousAds);
    payload.previous = {
      revenueRub: previous.coverage.salesComplete ? previous.kpi.revenueRub : null,
      adsRub: previous.coverage.adsComplete ? previous.kpi.adsRub : null,
      delivered: postings[0].fbo + postings[0].fbs,
    };
  }
  return payload;
}
