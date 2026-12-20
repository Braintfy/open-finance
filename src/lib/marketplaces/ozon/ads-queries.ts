// PURPOSE: Scoped Performance reads shared by the ad tiles, API and block sources.
import { campaignBudgetKopecks } from './performance/endpoints';
import { NextResponse, type NextRequest } from 'next/server';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { requireTenantRoute } from '@/lib/auth/guards';
import { db } from '@/lib/db/client';
import {
  ozonPerfCampaigns, ozonPerfCpoDaily, ozonPerfPhrases,
} from '@/lib/db/schema/marketplaces';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import { productKey } from '@/lib/metrics/ozon-sales';
import { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { analyticsAccountIds, performanceExpenseRows, performanceSkuRows } from './analytics-scope';
import { validSalesRequest, type OzonQueryPeriod } from './query-period';
import {
  adValues, campaignReport, parseAdRequest, rankedSummary, skuLabel, tableMetrics,
  type AdKind, type AdReport, type CampaignDay, type RankedRow, type SkuLabel,
} from './ads-analytics';

type Scope = { tenantId: string; accountId: string | null; period: OzonQueryPeriod };

function filter({ tenantId, accountId, period }: Scope) {
  return sql`s.tenant_id = ${tenantId}
    AND s.account_id IN (${analyticsAccountIds(tenantId, accountId)})
    AND s.date >= ${period.fromDate}::date AND s.date < ${period.toDateExclusive}::date`;
}

// Historical null campaign_id rows already cover all campaigns for that SKU/day.
// Prefer the current per-campaign report whenever both shapes are present.
function skuStats(scope: Scope, identifiers: boolean) {
  // Historical imports left both counters at zero after the header change. Read exact
  // direct attribution fields, never model sales or the seller's ceiling price.
  const compact = (value: SQL) => sql`translate(${value}, ' ' || chr(160) || chr(8239), '')`;
  const amount = compact(sql`coalesce(nullif(s.raw->>'Продажи в продвижении, ₽',''),
    nullif(s.raw->>'Продажи в продвижении ₽',''), nullif(s.raw->>'Продажи, ₽',''),
    nullif(s.raw->>'Продажи ₽',''), nullif(s.raw->>'Заказано на сумму, ₽',''), s.raw->>'Заказано на сумму ₽')`);
  const units = compact(sql`coalesce(nullif(s.raw->>'Продано товаров',''), s.raw->>'Заказы')`);
  return sql`SELECT s.account_id, s.sku, s.date, s.campaign_id, s.expense_kopecks,
    CASE WHEN ${amount} ~ '^[0-9]{1,12}([.,][0-9]{1,2})?$'
      THEN round(replace(${amount},',','.')::numeric * 100)::bigint ELSE s.orders_kopecks END AS orders_kopecks,
    CASE WHEN ${units} ~ '^[0-9]{1,9}$' THEN (${units})::int ELSE s.orders END AS orders,
    s.views, s.clicks, s.cart_adds
    ${identifiers ? sql`, s.raw->>'offer_id' AS offer_id, s.raw->>'Артикул' AS article` : sql``}
    FROM ${performanceSkuRows(filter(scope))} s`;
}

// Legacy snapshots stored the campaign's micro-roubles as if they were roubles.
// Re-read only the two budget fields until the account receives a new directory snapshot.
function storedBudget(raw: string | null, fallback: number | null) {
  if (raw == null) return fallback;
  try { return campaignBudgetKopecks(raw); } catch { return null; }
}

async function campaigns(scope: Scope): Promise<AdReport<'campaigns'>> {
  const c = ozonPerfCampaigns;
  const [daily, directory, shops] = await Promise.all([
    db.execute<CampaignDay>(sql`
      WITH stats AS (${skuStats(scope, false)})
      SELECT account_id AS "accountId", date::text AS date, campaign_id AS "campaignId",
             'sku' AS source, sum(expense_kopecks) AS expense, sum(orders_kopecks) AS ordered,
             sum(orders) AS orders, sum(views) AS views, sum(clicks) AS clicks, sum(cart_adds) AS carts,
             NULL::bigint AS money, NULL::bigint AS bonus, NULL::text AS "advObjectType", false AS mixed
      FROM stats GROUP BY account_id, date, campaign_id
      UNION ALL
      SELECT s.account_id, s.date::text, s.campaign_id, 'expense', s.total_spent_kopecks,
             NULL, NULL, NULL, NULL, NULL, s.money_spent_kopecks, s.bonus_spent_kopecks,
             s.adv_object_type, s.has_summary AND s.has_detail
      FROM ${performanceExpenseRows(filter(scope))} s
      UNION ALL
      SELECT s.account_id, s.date::text, NULL, 'cpo', s.expense_kopecks,
             NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false
      FROM ${ozonPerfCpoDaily} s WHERE ${filter(scope)}
    `),
    db.select({
      accountId: c.accountId, campaignId: c.campaignId, title: c.title, state: c.state,
      advObjectType: c.advObjectType, paymentType: c.paymentType, dailyBudgetKopecks: c.dailyBudgetKopecks,
      rawDaily: sql<string | null>`${c.raw}->>'dailyBudget'`, rawBudget: sql<string | null>`${c.raw}->>'budget'`,
      budgetKopecks: c.budgetKopecks, startDate: c.startDate, endDate: c.endDate,
    }).from(c).where(and(
      eq(c.tenantId, scope.tenantId), sql`${c.accountId} IN (${analyticsAccountIds(scope.tenantId, scope.accountId)})`,
    )),
    scope.accountId ? 1 : db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM (${analyticsAccountIds(scope.tenantId, null)}) shops
    `).then((rows) => rows[0].count),
  ]);
  return campaignReport(scope.period, daily, directory.map(({ rawDaily, rawBudget, ...row }) => ({
    ...row,
    dailyBudgetKopecks: storedBudget(rawDaily, row.dailyBudgetKopecks),
    budgetKopecks: storedBudget(rawBudget, row.budgetKopecks),
  })), shops);
}

// Group by store before ranking. Window totals always describe the entire selection,
// even for a one-row request from /blocks/sources.
async function ranking(scope: Scope, kind: 'top-ads' | 'search-phrases', limit: number) {
  const sku = kind === 'top-ads';
  const input = sku ? skuStats(scope, true) : sql`
    SELECT s.account_id, s.date, s.phrase, s.expense_kopecks, s.orders, s.views, s.clicks
    FROM ${ozonPerfPhrases} s WHERE ${filter(scope)}`;
  const item = sku ? sql`sku` : sql`phrase`;
  const amounts = sku ? sql`
    CASE WHEN count(DISTINCT nullif(offer_id, '')) = 1 THEN max(nullif(offer_id, '')) END AS "offerId",
    CASE WHEN count(DISTINCT nullif(article, '')) = 1 THEN max(nullif(article, '')) END AS "articleRaw",
    sum(orders_kopecks) AS ordered` : sql`NULL::bigint AS ordered`;
  return db.execute<RankedRow>(sql`
    WITH observations AS (${input}), grouped AS (
      SELECT account_id AS "accountId", ${item} AS item, ${amounts},
             sum(expense_kopecks) AS expense, sum(orders) AS orders, sum(views) AS views, sum(clicks) AS clicks
      FROM observations GROUP BY account_id, ${item}
    ), coverage AS (
      SELECT count(DISTINCT date) AS days, max(date)::text AS through FROM observations
    )
    SELECT grouped.*, days, through, count(*) OVER () AS "rowCount",
           sum(views) OVER () AS "allViews", sum(clicks) OVER () AS "allClicks",
           sum(orders) OVER () AS "allOrders", sum(ordered) OVER () AS "allOrdered",
           sum(expense) OVER () AS "allExpense"
    FROM grouped CROSS JOIN coverage
    ORDER BY ${sku ? sql`expense DESC` : sql`clicks DESC, views DESC`}, item, "accountId"
    LIMIT ${limit}
  `);
}

async function skuLabels(tenantId: string, rows: RankedRow[]) {
  // Resolve names separately. A duplicate or a product in another store can never multiply spend.
  const accounts = [...new Set(rows.map((r) => r.accountId))];
  const skus = [...new Set(rows.map((r) => r.item))];
  const articles = [...new Set(rows.flatMap((r) => [r.offerId, r.articleRaw]).filter(Boolean))];
  const articleMatch: SQL = articles.length ? sql`OR p.article IN ${articles}` : sql``;
  return db.execute<SkuLabel>(sql`
    SELECT p.marketplace_account_id AS "accountId", p.sku, p.name, p.article,
           p.metadata->>'ozonSku' AS "ozonSku", p.metadata->>'productId' AS "productId"
    FROM ${unitProducts} p
    WHERE p.tenant_id = ${tenantId} AND p.marketplace = 'ozon'
      AND p.marketplace_account_id IN ${accounts}
      AND (p.sku IN ${skus} OR p.metadata->>'ozonSku' IN ${skus}
           OR p.metadata->>'productId' IN ${skus} ${articleMatch})
  `);
}

async function topAds(scope: Scope, limit: number): Promise<AdReport<'top-ads'>> {
  const ranked = await ranking(scope, 'top-ads', limit);
  const summary = rankedSummary('top-ads', ranked[0]);
  const { tenantId, accountId, period } = scope;
  if (!ranked.length) return { ok: true, rows: [], period, summary };
  const [labels, sales] = await Promise.all([
    skuLabels(tenantId, ranked),
    getOzonSales({ tenantId, accountId, fromDate: period.fromDate, toDateExclusive: period.toDateExclusive }),
  ]);
  const rows = ranked.map((row) => {
    const label = skuLabel(row, labels);
    const product = sales.byProduct.get(productKey(row.accountId, row.item));
    return {
      ...tableMetrics(row), accountId: row.accountId, sku: row.item,
      article: label?.article ?? null, name: label?.name ?? null,
      buyerKopecks: product?.gross ?? null,
    };
  });
  return { ok: true, rows, period, summary, buyerCoverage: sales.coverage };
}

async function searchPhrases(scope: Scope, limit: number): Promise<AdReport<'search-phrases'>> {
  const ranked = await ranking(scope, 'search-phrases', limit);
  return {
    ok: true, period: scope.period, summary: rankedSummary('search-phrases', ranked[0]),
    rows: ranked.map((row) => ({ ...tableMetrics({ ...row, orders: null, expense: null }), accountId: row.accountId, phrase: row.item })),
  };
}

export async function getOzonAdValues(
  kind: AdKind, tenantId: string, accountId: string | null, period: OzonQueryPeriod,
): Promise<Record<string, number | null>> {
  if (!accountId || !validSalesRequest(period, accountId)) return adValues(kind, null);
  const scope = { tenantId, accountId, period };
  const summary = kind === 'campaigns' ? (await campaigns(scope)).summary
    : rankedSummary(kind, (await ranking(scope, kind, 1))[0]);
  return adValues(kind, summary, period);
}

export async function adResponse(kind: AdKind, req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const parsed = parseAdRequest(kind, new URL(req.url).searchParams);
    if (!parsed) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин, даты и число строк.' }, { status: 400 });
    }
    const scope = { tenantId: tenant.ctx.tenantId, ...parsed };
    const report = kind === 'campaigns' ? await campaigns(scope)
      : kind === 'top-ads' ? await topAds(scope, parsed.limit) : await searchPhrases(scope, parsed.limit);
    return NextResponse.json(report, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    console.error('[marketplaces] Could not read Ozon Performance report', kind);
    return NextResponse.json({ ok: false, error: 'Не удалось прочитать отчёт Ozon.' }, { status: 500 });
  }
}
