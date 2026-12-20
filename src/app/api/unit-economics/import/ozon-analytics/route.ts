// PURPOSE: Return the same shop-scoped product rows as the selected analytics block without proxying cookies.
import { dashboardPeriodSelector, effectiveOzonConfig } from '@/lib/blocks/analytics-period';
import { OZON_DASHBOARD } from '@/lib/blocks/analytics-layout';
import { getProductAnalytics } from '@/lib/marketplaces/ozon/product-analytics';
import { db } from '@/lib/db/client';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import { analyticsAccountPredicate } from '@/lib/marketplaces/ozon/analytics-scope';
import { shiftIsoDate } from '@/lib/marketplaces/ozon/sync/perf-period';
import { validSalesRequest } from '@/lib/marketplaces/ozon/query-period';
import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { loadLayout } from '@/lib/blocks/queries';
import { getPageWorkspaceScope } from '@/lib/workspaces/active';
import {
  OzonAnalyticsBlockConfigSchema,
  resolvePeriod,
} from '@/lib/blocks/catalog/unit-ozon-analytics-types';

export async function POST(req: NextRequest) {
  const tenant = await requireTenantRoute();
  if (!tenant.ok) return tenant.response;
  const selectPeriod = dashboardPeriodSelector(req.nextUrl.search, OZON_DASHBOARD);
  if (!selectPeriod) return NextResponse.json({ ok: false, error: 'Проверьте даты Ozon.' }, { status: 400 });
  try {
    return await readProducts(req, tenant.ctx, selectPeriod);
  } catch {
    return NextResponse.json({ ok: false, error: 'Не удалось получить данные Ozon.' }, { status: 500 });
  }
}

async function readProducts(
  req: NextRequest,
  session: { tenantId: string; userId: string },
  selectPeriod: NonNullable<ReturnType<typeof dashboardPeriodSelector>>,
) {

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ ok: false, error: 'Bad payload' }, { status: 400 });
  }
  const { sourceBlockId, sourcePageKey } = body as {
    sourceBlockId?: string;
    sourcePageKey?: string;
  };
  if (typeof sourceBlockId !== 'string' || !sourceBlockId || sourceBlockId.length > 200 ||
      typeof sourcePageKey !== 'string' || !sourcePageKey || sourcePageKey.length > 200) {
    return NextResponse.json(
      { ok: false, error: 'sourceBlockId and sourcePageKey required' },
      { status: 400 },
    );
  }

  // Источник импорта — страница АКТИВНОГО кабинета (cross-workspace запрещён).
  const scope = await getPageWorkspaceScope(
    session.tenantId,
    session.userId,
    sourcePageKey,
  );
  const layout = await loadLayout({
    tenantId: session.tenantId,
    userId: session.userId,
    pageKey: sourcePageKey,
    workspaceId: scope.workspaceId,
    workspaceTemplate: scope.template,
  });
  const sourceBlock = layout.blocks.find((b) => b.id === sourceBlockId);
  if (!sourceBlock) {
    return NextResponse.json({ ok: false, error: 'Source block not found' }, { status: 404 });
  }
  if (sourceBlock.type !== 'unit.ozon-analytics') {
    return NextResponse.json(
      { ok: false, error: 'Source block is not unit.ozon-analytics' },
      { status: 400 },
    );
  }

  const cfgParse = OzonAnalyticsBlockConfigSchema.safeParse(effectiveOzonConfig(
    sourceBlock.type, sourceBlock.config ?? {}, selectPeriod(sourcePageKey),
  ));
  if (!cfgParse.success) {
    return NextResponse.json(
      { ok: false, error: 'Source block config invalid' },
      { status: 400 },
    );
  }
  const cfg = cfgParse.data;
  const period = resolvePeriod(cfg.periodPreset, cfg.customFrom, cfg.customTo);

  if (!validSalesRequest(period.msc, cfg.accountId)) {
    return NextResponse.json({ ok: false, error: 'Проверьте магазин и даты Ozon.' }, { status: 400 });
  }
  const shops = await db.select({ id: marketplaceAccounts.id, name: marketplaceAccounts.name })
    .from(marketplaceAccounts).where(analyticsAccountPredicate(session.tenantId, cfg.accountId)).limit(2);
  if (shops.length !== 1) {
    return NextResponse.json({ ok: false, error: 'Выберите один доступный магазин в исходном блоке аналитики Ozon.' }, { status: 400 });
  }
  const [shop] = shops;
  const data = await getProductAnalytics(session.tenantId, shop.id, period.msc);
  if (!data.coverage.salesComplete && data.coverage.days === 0) {
    return NextResponse.json({ ok: false, error: 'В выбранном периоде нет начислений Ozon.' }, { status: 422 });
  }

  return NextResponse.json({
    ok: true,
    rows: data.rows,
    measures: {
      periodDays: data.coverage.requested,
      totalRevenue: data.totals.revenueRub,
      hasPaymentsData: data.coverage.salesComplete && !data.coverage.unmatched,
      hasAdsData: data.coverage.productAdsComplete,
      hasDrrData: data.coverage.comparable && data.coverage.productAdsComplete && !data.coverage.unmatched,
      useOzonTurnover: cfg.useOzonTurnover,
    },
    source: {
      accountId: shop.id,
      accountName: shop.name,
      fromDate: period.msc.fromDate,
      toDate: shiftIsoDate(period.msc.toDateExclusive, -1),
      periodPreset: cfg.periodPreset,
      customFrom: cfg.customFrom,
      customTo: cfg.customTo,
    },
    fetchedAt: new Date().toISOString(),
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
