// PURPOSE: Rank positive buyer payments by Ozon shop and SKU. Reconcile negative
// corrections separately and share exact integer values between ABC and block bindings.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import { productKey, type Sales } from '@/lib/metrics/ozon-sales';
import type { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { isIsoDate } from '@/lib/metrics/period';
import { analyticsAccountPredicate } from './analytics-scope';
import { parseOzonPeriodFromRequest, validSalesRequest, type OzonQueryPeriod } from './query-period';
import { dailyCoverage, type Store } from './stock-analytics';

type Group = 'A' | 'B' | 'C';
type CatalogItem = { accountId: string | null; sku: string | null; article: string | null; name: string | null };
type SalesInput = {
  byProduct: ReadonlyMap<string, Pick<Sales, 'gross'>>;
  total: Pick<Sales, 'gross' | 'refunds'>;
  coverage: Awaited<ReturnType<typeof getOzonSales>>['coverage'];
  observedDates: string[];
};

export function parseAbcRequest(params: URLSearchParams) {
  const keys = ['accountId', 'fromDate', 'toDateExclusive', 'from', 'to'];
  if (keys.some((key) => params.getAll(key).length > 1)) return null;
  const legacy = params.has('from') || params.has('to');
  if (legacy && (params.has('fromDate') || params.has('toDateExclusive'))) return null;
  if (legacy && ['from', 'to'].some((key) => {
    const date = params.get(key) ?? '';
    return !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(date)
      || !isIsoDate(date.slice(0, 10));
  })) return null;
  const accountId = params.get('accountId');
  const period = parseOzonPeriodFromRequest(
    params.get('fromDate'), params.get('toDateExclusive'), params.get('from'), params.get('to'),
  );
  return validSalesRequest(period, accountId) ? { accountId, period } : null;
}

function checked(amount: number) {
  if (!Number.isSafeInteger(amount)) throw new RangeError('ABC amount exceeds safe kopeck range');
  return amount;
}

function groupFor(previous: number, total: number): Group {
  // A SKU crossing a threshold closes its current group. Cross-products of
  // otherwise safe kopeck amounts can exceed Number.MAX_SAFE_INTEGER.
  const pct = BigInt(previous) * 100n;
  return pct < BigInt(total) * 80n ? 'A' : pct < BigInt(total) * 95n ? 'B' : 'C';
}

function rankProducts(sales: SalesInput, stores: Store[], catalog: CatalogItem[]) {
  const eligible = new Set(stores.map((s) => s.id));
  const lookup = new Map<string, CatalogItem | null>();
  for (const item of catalog) {
    if (!item.accountId || !eligible.has(item.accountId) || !item.sku?.trim()) continue;
    const key = productKey(item.accountId, item.sku.trim());
    // An ambiguous match cannot choose a label or multiply the payment.
    lookup.set(key, lookup.has(key) ? null : item);
  }
  const entries = [];
  let totalKopecks = 0;
  let correctionsKopecks = 0;
  let unmatched = 0;
  for (const [key, item] of sales.byProduct) {
    if (item.gross === 0) continue;
    const colon = key.indexOf(':');
    const accountId = key.slice(0, colon);
    const sku = key.slice(colon + 1);
    if (!eligible.has(accountId) || colon < 1 || !sku) throw new Error('ABC shop scope changed');
    const product = lookup.get(key);
    if (!product) unmatched++;
    const revenueKopecks = checked(item.gross);
    if (revenueKopecks > 0) totalKopecks = checked(totalKopecks + revenueKopecks);
    else correctionsKopecks = checked(correctionsKopecks + revenueKopecks);
    entries.push({
      accountId, sku, matched: Boolean(product), offerId: product?.article?.trim() || `SKU ${sku}`,
      name: product?.name?.trim() || null, revenueKopecks, revenueRub: revenueKopecks / 100,
    });
  }
  if (totalKopecks + correctionsKopecks !== checked(sales.total.gross)) {
    throw new Error('ABC totals do not reconcile with buyer payments');
  }
  entries.sort((a, b) => b.revenueKopecks - a.revenueKopecks ||
    a.accountId.localeCompare(b.accountId) || a.sku.localeCompare(b.sku));

  const group = (label: Group, threshold: number) => ({
    label, threshold, productCount: 0, revenueKopecks: 0, revenueRub: 0, sharePct: 0,
  });
  const byGroup = { A: group('A', 80), B: group('B', 95), C: group('C', 100) };
  const groups = Object.values(byGroup);
  let cumulative = 0;
  const rows = entries.filter((r) => r.revenueKopecks > 0).map((r) => {
    const label = groupFor(cumulative, totalKopecks);
    cumulative += r.revenueKopecks;
    byGroup[label].revenueKopecks += r.revenueKopecks;
    byGroup[label].productCount++;
    return {
      ...r, group: label, sharePct: (r.revenueKopecks / totalKopecks) * 100,
      cumulativeSharePct: (cumulative / totalKopecks) * 100,
    };
  });
  for (const g of groups) {
    g.sharePct = totalKopecks ? (g.revenueKopecks / totalKopecks) * 100 : 0;
    g.revenueRub = g.revenueKopecks / 100;
  }
  const corrections = entries.filter((r) => r.revenueKopecks < 0).reverse();
  return { rows, groups, corrections, unmatched, totalKopecks, correctionsKopecks };
}

export function calculateOzonAbc(
  period: OzonQueryPeriod, stores: Store[], sales: SalesInput, catalog: CatalogItem[],
) {
  if (!validSalesRequest(period, null)) throw new RangeError('Invalid ABC period');
  const { rows, groups, corrections, unmatched, totalKopecks, correctionsKopecks } =
    rankProducts(sales, stores, catalog);
  const { gaps } = dailyCoverage(period, sales.observedDates);
  const complete = stores.length > 0 && !gaps.length && sales.coverage.rejected === 0 &&
    sales.coverage.days === sales.coverage.requested;
  const values = {
    value: complete ? groups[0].productCount : null,
    aRevenue: complete ? groups[0].revenueKopecks : null,
    bRevenue: complete ? groups[1].revenueKopecks : null,
    cRevenue: complete ? groups[2].revenueKopecks : null,
  };
  return {
    period, stores, groups, rows, corrections, totalKopecks, totalRevenueRub: totalKopecks / 100,
    correctionsKopecks, signedKopecks: sales.total.gross, refundsKopecks: checked(sales.total.refunds),
    coverage: { ...sales.coverage, gaps, complete, unmatched }, values,
  };
}

export function abcFields(data: Pick<ReturnType<typeof calculateOzonAbc>, 'values'> | null) {
  const v = data?.values;
  return [
    { name: 'value', label: 'Группа A (SKU)', value: v?.value ?? null, format: 'number' as const },
    { name: 'aRevenue', label: 'Оплаты группы A', value: v?.aRevenue ?? null, format: 'money' as const },
    { name: 'bRevenue', label: 'Оплаты группы B', value: v?.bRevenue ?? null, format: 'money' as const },
    { name: 'cRevenue', label: 'Оплаты группы C', value: v?.cRevenue ?? null, format: 'money' as const },
  ];
}

export async function getOzonAbc(tenantId: string, accountId: string | null, period: OzonQueryPeriod) {
  if (!validSalesRequest(period, accountId)) throw new RangeError('Invalid ABC request');
  // Keep the calculator importable in offline checks without opening the DB client.
  const [{ db }, { getOzonSales }] = await Promise.all([
    import('@/lib/db/client'), import('@/lib/metrics/ozon-sales-query'),
  ]);
  const [accounts, sales] = await Promise.all([
    db.select({ id: marketplaceAccounts.id, name: marketplaceAccounts.name, status: marketplaceAccounts.status })
      .from(marketplaceAccounts).where(analyticsAccountPredicate(tenantId, accountId))
      .orderBy(marketplaceAccounts.name, marketplaceAccounts.id),
    getOzonSales({ tenantId, accountId, fromDate: period.fromDate, toDateExclusive: period.toDateExclusive }),
  ]);
  const stores = accounts.map((s, i) => ({ ...s, name: s.name.trim() || `Магазин ${i + 1}` }));
  const catalog = sales.byProduct.size ? await db.select({
    accountId: unitProducts.marketplaceAccountId, name: unitProducts.name, article: unitProducts.article,
    sku: sql<string | null>`coalesce(nullif(trim(${unitProducts.metadata}->>'ozonSku'), ''), ${unitProducts.sku})`,
  }).from(unitProducts).where(and(
    eq(unitProducts.tenantId, tenantId), eq(unitProducts.marketplace, 'ozon'),
    inArray(unitProducts.marketplaceAccountId, stores.map((s) => s.id)),
  )) : [];
  return calculateOzonAbc(period, stores, {
    total: sales.total, byProduct: sales.byProduct, coverage: sales.coverage,
    observedDates: [...sales.byDay.keys()].filter((day) => !sales.incompleteDays.has(day)),
  }, catalog);
}
