// PURPOSE: GET /api/blocks/sources — каталог доступных источников для cross-block формул.
import { selectOzonShop } from '@/lib/marketplaces/ozon/shop-selection';
import { db } from '@/lib/db/client';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import { analyticsAccountPredicate } from '@/lib/marketplaces/ozon/analytics-scope';
import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { configuredInput, configuredStockTotal } from '@/lib/blocks/source-values';
import { sourcePages } from '@/lib/blocks/source-pages';
import { titleOf, typeMeta } from '@/lib/blocks/page-links';
import { cashflowFields, cashflowSelection, transactionSelection, type CashflowRequest } from '@/lib/blocks/cashflow-sources';
import { resolvePeriod } from '@/lib/blocks/period-resolver';
import { applySourceBindingMigration } from '@/lib/blocks/source-binding';
import { getCashflowKpi } from '@/lib/cashflow/queries';
import { listInboxChannels, listInboxMessages } from '@/lib/inbox/queries';
import { getCurrencyRates } from '@/lib/currency/queries';
import type { CurrencyRate } from '@/lib/currency/types';
import type { BlockInstance } from '@/lib/blocks/types';
import { getProductAnalytics } from '@/lib/marketplaces/ozon/product-analytics';
import { productFields } from '@/lib/blocks/catalog/unit-ozon-analytics-queries';
import { getOzonClusterStocksTotals, getOzonStockByTypeTotals } from '@/lib/blocks/catalog/unit-ozon-cluster-queries';
import { dashboardPeriodSelector, effectiveOzonConfig, parsePeriodValue } from '@/lib/blocks/analytics-period';
import { OZON_DASHBOARD } from '@/lib/blocks/analytics-layout';
import { adFields, type AdKind } from '@/lib/marketplaces/ozon/ads-analytics';
import { getOzonAdValues } from '@/lib/marketplaces/ozon/ads-queries';
import { getOzonAbc, abcFields } from '@/lib/marketplaces/ozon/abc-analytics';
import { comparisonPeriod, resolveOzonQueryPeriod, validSalesRequest } from '@/lib/marketplaces/ozon/query-period';
import { dataHealth } from '@/lib/marketplaces/ozon/data-health';
import { healthLabels, healthValues } from '@/lib/marketplaces/ozon/health-values';
import { getAggregateForRange } from '@/lib/marketplaces/ozon/analytics-range';
import { overviewFields } from '@/lib/marketplaces/ozon/analytics-values';
import { OzonAnalyticsBlockConfigSchema } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { createStockReader } from '@/lib/blocks/stock-source-queries';
import { formulaSourceFields } from '@/lib/blocks/formula-sources';

type SourceField = {
  name: string;
  label: string;
  value: number | string | null;
  format?: 'money' | 'number' | 'text';
  /**
   * L2-подкатегория поля внутри блока (для модалки связей):
   * `Текущий период` / `Прошлый период` / `Δ изменения` / `Top-SKU` /
   * `Остатки` / `Итоги по магазину` / `Метаданные`. Если не задано —
   * UI кладёт в `Текущий период` (дефолт). Только Ozon-блоки группируют
   * поля; для остальных оставляем undefined.
   */
  group?: string;
};

type SourceBlock = {
  blockId: string;
  pageKey: string;
  pageLabel: string;
  type: string;
  typeLabel: string;
  category: string;
  label: string;
  fields: SourceField[];
  /**
   * L1-метка экземпляра блока (для модалки связей категории `Аналитика
   * Ozon`). Формат: `Ozon · аналитика · 7 дней (Главная)`. Включает
   * period preset → читабельный текст, чтобы пользователь не путал
   * блок «Ozon · аналитика · 7 дней» с «Ozon · аналитика · 30 дней» на
   * разных страницах.
   */
  instanceLabel: string;
  /**
   * Ключ периода для бейджа в пикере (например '30d', '7d', 'mtd').
   * Синхронизирован с formatPeriodKey из values.tsx.
   * Для не-Ozon блоков — null.
   */
  periodKey: string | null;
};

/**
 * Порядок категорий блоков в модалке привязок: аналитика впереди (это самое
 * интересное для пользователя при настройке формул), затем юнит-экономика,
 * финансы, KPI, графики/таблицы, и т.д.
 */
const CATEGORY_ORDER: readonly string[] = [
  'Аналитика Ozon',
  'Маркетплейсы',
  'Склад',
  'Юнит-экономика',
  'Финансы',
  'KPI',
  'Графики',
  'Таблицы',
  'Данные',
  'Вычисления',
  'Кэшфлоу',
  'Входящие',
  'Навигация',
  'AI',
  'Другое',
];

function categoryRank(cat: string): number {
  const i = CATEGORY_ORDER.indexOf(cat);
  return i === -1 ? CATEGORY_ORDER.length : i;
}

/** Pretty label для periodPreset из cfg Ozon-блока. Используется в L1. */
function periodPresetLabel(
  preset: string | undefined,
  from: string | null | undefined,
  to: string | null | undefined,
): string | null {
  switch (preset) {
    case 'today':
      return 'Сегодня';
    case 'yesterday':
      return 'Вчера';
    case '7d':
      return '7 дней';
    case '14d':
      return '14 дней';
    case '30d':
      return '30 дней';
    case 'mtd':
      return 'Текущий месяц';
    case 'all_time':
      return 'Всё время';
    case 'custom': {
      if (!from || !to) return 'Произвольный период';
      try {
        const dFrom = new Date(from);
        const dTo = new Date(to);
        if (Number.isNaN(dFrom.getTime()) || Number.isNaN(dTo.getTime())) {
          return 'Произвольный период';
        }
        const fmt = (d: Date) =>
          d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
        return `${fmt(dFrom)}–${fmt(dTo)} ${dTo.getFullYear()}`;
      } catch {
        return 'Произвольный период';
      }
    }
    default:
      return null;
  }
}

/**
 * Группа поля внутри Ozon-блока (L2 в модалке связей).
 * Эвристика по name: префиксы/суффиксы говорят о назначении поля.
 *
 * Правила (порядок важен):
 *   - `delta*`          → `Δ изменения`
 *   - `*Prev` (суффикс) → `Прошлый период`
 *   - `top1*` или avgDrr/maxDrr → `Top-SKU`
 *   - `stock*` / `*Stock*` / `reserved*` / `promised*` / `freeStock` /
 *     `totalStockValue*` → `Остатки`
 *   - `label` → `Метаданные` (служебное поле «Название»)
 *   - всё остальное → `Текущий период`
 */
function groupForOzonField(name: string): string {
  if (name.startsWith('delta')) return 'Δ изменения';
  if (/Prev$/.test(name)) return 'Прошлый период';
  if (
    name.startsWith('top1') ||
    name === 'avgDrr' ||
    name === 'maxDrr'
  ) {
    return 'Top-SKU';
  }
  if (
    /^(stock|freeStock|reservedStock|promisedStock)/.test(name) ||
    /Stock$/.test(name) ||
    name === 'totalStockValueRub' ||
    name === 'skuCount'
  ) {
    return 'Остатки';
  }
  if (name === 'label') return 'Метаданные';
  return 'Текущий период';
}

/** Назначить `group` всем полям Ozon-блока (in-place, возвращает тот же массив). */
function decorateOzonGroups(fields: SourceField[]): SourceField[] {
  for (const f of fields) {
    if (!f.group) f.group = groupForOzonField(f.name);
  }
  return fields;
}

/**
 * Строит L1-instanceLabel блока: `{typeLabel} · {periodLabel} ({pageLabel})`.
 * Для блоков без периода (например, Остатки-по-кластерам) — `{typeLabel} ({pageLabel})`.
 * Для не-Ozon блоков — просто `{label} ({pageLabel})`, чтобы UI всегда имел
 * фоллбек.
 */
/** Вычисляет ключ периода из конфига блока — синхронизировано с formatPeriodKey в values.tsx. */
function computePeriodKey(cfg: Record<string, unknown> | undefined): string | null {
  if (!cfg) return null;
  const preset = typeof cfg.periodPreset === 'string' ? cfg.periodPreset : null;
  if (!preset) return null;
  if (preset !== 'custom') return preset;
  const from = typeof cfg.customFrom === 'string' ? cfg.customFrom : '';
  const to = typeof cfg.customTo === 'string' ? cfg.customTo : '';
  if (!from || !to) return null;
  return `custom:${from}:${to}`;
}

function buildInstanceLabel(args: {
  type: string;
  typeLabel: string;
  label: string;
  pageLabel: string;
  config: Record<string, unknown> | undefined;
}): string {
  const cfg = args.config ?? {};
  const isOzon = args.type.startsWith('unit.ozon-');
  if (isOzon) {
    const preset = typeof cfg.periodPreset === 'string' ? cfg.periodPreset : undefined;
    const periodLabel = periodPresetLabel(
      preset,
      typeof cfg.customFrom === 'string' ? cfg.customFrom : null,
      typeof cfg.customTo === 'string' ? cfg.customTo : null,
    );
    const base = periodLabel ? `${args.typeLabel} · ${periodLabel}` : args.typeLabel;
    // Дополнительно показываем заголовок блока в скобках, чтобы
    // отличить два «Ozon · аналитика · 7 дней» на одной странице.
    const titleSuffix =
      args.label && args.label !== args.typeLabel ? ` (${args.label})` : '';
    return `${base}${titleSuffix} — ${args.pageLabel}`;
  }
  return `${args.label} — ${args.pageLabel}`;
}

function cashflowReader(tenantId: string) {
  type Read = Awaited<ReturnType<typeof getCashflowKpi>> | null;
  const cache = new Map<string, Promise<Read>>();
  const lanes = [Promise.resolve(), Promise.resolve()];
  return (selection: CashflowRequest | null): Promise<Read> => {
    if (!selection) return Promise.resolve(null);
    const key = JSON.stringify(selection);
    const hit = cache.get(key);
    if (hit) return hit;
    if (cache.size >= 24) return Promise.resolve(null);
    const { metric, period, source, categoryName, counterparty } = selection;
    const lane = cache.size % lanes.length;
    const read = lanes[lane].then(() => {
      const { from, to } = resolvePeriod(period.preset, period.customFrom, period.customTo);
      return getCashflowKpi({ tenantId, metric, from, to, source: source ?? undefined, categoryName, counterparty });
    }).catch(() => {
      console.error('[blocks/sources] Cashflow data unavailable');
      return null;
    });
    lanes[lane] = read.then(() => undefined);
    cache.set(key, read);
    return read;
  };
}

async function fieldsForBlock(
  block: BlockInstance,
  tenantId: string,
  currencyRatesByCode: Map<string, CurrencyRate>,
  singleShop: string | null,
): Promise<SourceField[]> {
  if (block.type === 'unit.ozon-calculator' || block.type === 'unit.yandex-calculator') {
    const ozon = block.type === 'unit.ozon-calculator';
    const price = configuredInput(block.config ?? {}, ozon ? 'price' : 'sellerPrice');
    const priceKopecks = price == null || !Number.isSafeInteger(Math.round(price * 100)) ? null : Math.round(price * 100);
    const stock = configuredInput(block.config ?? {}, 'stock');
    return [
      { name: 'value', label: ozon ? 'Плановая цена до скидки' : 'Цена продавца', value: priceKopecks, format: 'money' },
      { name: 'price', label: ozon ? 'Плановая цена до скидки' : 'Цена продавца', value: priceKopecks, format: 'money' },
      ...(ozon ? [{ name: 'priceWithSpp', label: 'Плановая цена с СПП', value: null, format: 'money' as const }] : []),
      { name: 'stock', label: 'Остаток', value: stock, format: 'number' },
      { name: 'profitPerUnit', label: 'Плановая прибыль за единицу', value: null, format: 'money' },
      { name: 'profitPerMonth', label: 'Плановая прибыль за месяц', value: null, format: 'money' },
      { name: 'margin', label: 'Плановая маржа (%)', value: null, format: 'number' },
      { name: 'roi', label: 'Плановый ROI (%)', value: null, format: 'number' },
    ];
  }
  if (block.type === 'unit.ozon-multi-table') {
    const rows = Array.isArray(block.config?.rows) ? (block.config.rows as Array<Record<string, unknown>>) : [];
    const stockTotal = configuredStockTotal(rows, 'inputs');
    return [
      { name: 'value', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'rowsCount', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'stockTotal', label: 'Сумма остатков', value: stockTotal, format: 'number' },
      // Live-вычисляемые на клиенте; здесь — только метки для cross-page picker.
      { name: 'totalProfitMonth', label: 'Плановая прибыль за месяц', value: null, format: 'money' },
      { name: 'totalMoneyInGoods', label: 'Деньги в товаре', value: null, format: 'money' },
      { name: 'totalStockValue', label: 'Себестоимость остатка', value: null, format: 'money' },
      { name: 'avgMargin', label: 'Средняя плановая маржа (%)', value: null, format: 'number' },
      { name: 'avgRoi', label: 'Средний ROI', value: null, format: 'number' },
      { name: 'profitableCount', label: 'Прибыльных', value: null, format: 'number' },
      { name: 'lossCount', label: 'Убыточных', value: null, format: 'number' },
    ];
  }
  if (block.type.startsWith('unit.ozon-')) {
    const config = block.config ?? {};
    const accountId = typeof config.accountId === 'string' ? config.accountId : null;
    const selected = parsePeriodValue({
      preset: config.periodPreset, customFrom: config.customFrom, customTo: config.customTo,
    }, 400);
    const range = selected ? resolveOzonQueryPeriod(selected.preset, selected.customFrom, selected.customTo) : null;
    const period = validSalesRequest(range, accountId) ? range : null;
    const kind = block.type.slice('unit.ozon-'.length);
    if (kind === 'analytics') {
      // A single-shop block may auto-select only the sole active store.
      const shop = accountId ?? singleShop;
      const cfg = OzonAnalyticsBlockConfigSchema.safeParse(config);
      const report = cfg.success && shop && period
        ? await getProductAnalytics(tenantId, shop, period, true).catch(() => null) : null;
      return productFields(report);
    }
    if (kind === 'kpi' || kind === 'chart') {
      try {
        if (!period) throw new Error('Invalid period');
        const [current, previous] = await Promise.all([
          getAggregateForRange({ tenantId, accountId, ...period }),
          kind === 'kpi' ? getAggregateForRange({ tenantId, accountId,
            ...comparisonPeriod(period, String(config.compareMode ?? 'previous')),
          }) : undefined,
        ]);
        return overviewFields(current, previous);
      } catch {
        return overviewFields(null, kind === 'kpi' ? null : undefined);
      }
    }
    if (kind === 'campaigns' || kind === 'top-ads' || kind === 'search-phrases') {
      const type: AdKind = kind;
      const values = period ? await getOzonAdValues(type, tenantId, accountId ?? singleShop, period).catch(() => null) : null;
      return adFields(type).map((field) => ({ ...field, value: values?.[field.name] ?? null }));
    }
    if (kind === 'abc') return abcFields(period ? await getOzonAbc(tenantId, accountId, period).catch(() => null) : null);
    if (kind === 'stock-clusters') {
      const t = await getOzonStockByTypeTotals(tenantId, accountId).catch(() => null);
      return [
        { name: 'value', label: 'В наличии (шт.)', value: t?.totalStock ?? null, format: 'number' },
        { name: 'totalStock', label: 'В наличии (шт.)', value: t?.totalStock ?? null, format: 'number' },
        { name: 'rowsCount', label: 'Типов склада с остатком', value: t?.rowsCount ?? null, format: 'number' },
      ];
    }
    if (kind === 'warehouse-clusters') {
      const t = await getOzonClusterStocksTotals(tenantId, accountId, config.source, period, config.groupBy).catch(() => null);
      return [
        { name: 'value', label: 'Всего с ожидаемым (шт.)', value: t?.totalStock ?? null, format: 'number' },
        { name: 'totalStock', label: 'Всего с ожидаемым (шт.)', value: t?.totalStock ?? null, format: 'number' },
        { name: 'freeStock', label: 'Свободно (шт.)', value: t?.freeStock ?? null, format: 'number' },
        { name: 'reservedStock', label: 'В резерве (шт.)', value: t?.reservedStock ?? null, format: 'number' },
        { name: 'promisedStock', label: 'Ожидается (шт.)', value: t?.promisedStock ?? null, format: 'number' },
        { name: 'skuCount', label: 'SKU', value: t?.skuCount ?? null, format: 'number' },
        { name: 'ordersInPeriod', label: 'Отправления по дате создания', value: t?.ordersInPeriod ?? null, format: 'number' },
        { name: 'revenueInPeriod', label: 'Сумма заказов по дате создания (МСК)', value: t?.revenueInPeriod ?? null, format: 'money' },
        { name: 'clustersCount', label: 'Строк кластеров', value: t?.clustersCount ?? null, format: 'number' },
        { name: 'warehousesCount', label: 'Складов', value: t?.warehousesCount ?? null, format: 'number' },
      ];
    }
    if (kind === 'data-health') {
      const report = await dataHealth(tenantId, accountId).catch(() => null);
      const values: Record<string, number | string | null> = healthValues(report?.accounts ?? []);
      return healthLabels.split(',').map((s) => {
        const [name, label] = s.split('=');
        return { name, label, value: values[name] ?? null, format: /Status|Message/.test(name) ? 'text' : 'number' };
      });
    }
    if (kind === 'ai-insights') {
      // Reports are per-user and generated only by an explicit request. Never initiate one in a picker.
      return [
        { name: 'value', label: 'Выводов', value: null, format: 'number' },
        { name: 'criticalCount', label: 'Критических', value: null, format: 'number' },
        { name: 'aiReports', label: 'Отчётов ИИ', value: null, format: 'number' },
      ];
    }
  }
  if (block.type === 'unit.my-store-table') {
    const rows = Array.isArray(block.config?.rows) ? (block.config.rows as Array<Record<string, unknown>>) : [];
    const stockTotal = configuredStockTotal(rows, 'values');
    return [
      { name: 'value', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'rowsCount', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'stockTotal', label: 'Сумма остатков', value: stockTotal, format: 'number' },
      { name: 'totalRevenue', label: 'Плановая выручка за месяц', value: null, format: 'money' },
      { name: 'totalProfit', label: 'Плановая прибыль за месяц', value: null, format: 'money' },
      { name: 'avgMargin', label: 'Средняя плановая маржа (₽/шт.)', value: null, format: 'money' },
    ];
  }
  if (block.type === 'currency.rates') {
    const cfg = block.config ?? {};
    const codesRaw = Array.isArray(cfg.codes) ? cfg.codes : ['USD', 'EUR', 'CNY', 'AED'];
    const codes = codesRaw
      .map((c) => (typeof c === 'string' ? c.toUpperCase() : ''))
      .filter(Boolean);
    const primaryRaw = typeof cfg.primaryCode === 'string' ? cfg.primaryCode.toUpperCase() : codes[0];
    const primaryCode = primaryRaw && codes.includes(primaryRaw) ? primaryRaw : codes[0];
    const fields: SourceField[] = [];
    const primary = primaryCode ? currencyRatesByCode.get(primaryCode) : undefined;
    fields.push({
      name: 'value',
      label: primary ? `${primary.code}/RUB` : 'Курс',
      value: primary?.rateRub ?? null,
      format: 'number',
    });
    for (const code of codes) {
      const rate = currencyRatesByCode.get(code);
      const key = code.toLowerCase();
      fields.push({
        name: key,
        label: `${code} (₽)`,
        value: rate?.rateRub ?? null,
        format: 'number',
      });
      if (rate && rate.previousRub !== null && rate.previousRub > 0) {
        const delta = ((rate.rateRub - rate.previousRub) / rate.previousRub) * 100;
        fields.push({
          name: `${key}_change`,
          label: `${code} Δ%`,
          value: Number(delta.toFixed(4)),
          format: 'number',
        });
      }
    }
    return fields;
  }
  if (block.type === 'inbox.channel-feed') {
    const [channels, latest] = await Promise.all([
      listInboxChannels(tenantId, block.id),
      listInboxMessages({ tenantId, blockId: block.id, limit: 1 }),
    ]);
    const total = channels.reduce((sum, channel) => sum + channel.totalCount, 0);
    const message = latest[0];
    return [
      { name: 'value', label: 'Всего сообщений', value: total, format: 'number' },
      { name: 'count', label: 'Всего сообщений', value: total, format: 'number' },
      { name: 'latestSubject', label: 'Последняя тема', value: message?.subject ?? null, format: 'text' },
      { name: 'latestSender', label: 'Последний отправитель', value: message?.senderName ?? message?.senderAddress ?? null, format: 'text' },
      { name: 'latestPreview', label: 'Последнее превью', value: message?.preview ?? null, format: 'text' },
    ];
  }
  return [
    { name: 'value', label: 'Значение', value: null },
  ];
}

export async function GET(req: Request) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const params = new URL(req.url).searchParams;
    const selected = params.get('cashPage') ?? 'cashflow';
    const cashSource = params.get('cashSource');
    if (params.getAll('cashPage').length > 1 || params.getAll('cashSource').length > 1 ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(selected) || (cashSource !== null && (!cashSource || cashSource.length > 50))) {
      return NextResponse.json({ ok: false, error: 'Некорректный источник операций.' }, { status: 400 });
    }
    params.delete('cashPage');
    params.delete('cashSource');
    const sourceFor = (page: string) => page === 'cashflow' ? cashSource : null;
    const selectPeriod = dashboardPeriodSelector(params.toString(), OZON_DASHBOARD);
    if (!selectPeriod) return NextResponse.json({ ok: false, error: 'Некорректный период Ozon.' }, { status: 400 });
    const { tenantId, userId } = tenant.ctx;

    const availablePages = (await sourcePages(tenantId, userId)).map((page) => ({
      ...page, blocks: applySourceBindingMigration(page.blocks),
    }));
    const active = await db.select({ id: marketplaceAccounts.id, status: marketplaceAccounts.status })
      .from(marketplaceAccounts).where(analyticsAccountPredicate(tenantId, null)).limit(2);
    const singleShop = selectOzonShop(active, null)?.id ?? null;
    const cashReader = cashflowReader(tenantId);
    const currencyRatesList = await getCurrencyRates().catch(() => {
      console.error('[blocks/sources] Currency rates unavailable');
      return [] as CurrencyRate[];
    });
    const currencyRatesByCode = new Map(currencyRatesList.map((r) => [r.code, r]));

    // Виртуальная страница `__virtual` — содержит cashflow KPI как «псевдо-блоки»
    // (income/expense/balance). Любой блок на любой странице может биндиться
    // на них по refs `@__virtual:cashflow.kpi.{metric}.{field}`.
    const virtualFor = (page: string) => buildVirtualCashflowPage(cashReader, selectPeriod(page), sourceFor(page));
    const virtualPage = await virtualFor(availablePages.some((page) => page.pageKey === selected) ? selected : 'cashflow');

    const stockReader = createStockReader({ tenantId, userId });
    const formulas = new Map<SourceBlock, Record<string, unknown>>();
    const pages = await Promise.all(availablePages.map(async ({ pageKey, label: pLabel, blocks: originals }) => {
      const blocks = await Promise.all(originals.map(async (original) => {
        const block = { ...original, config: effectiveOzonConfig(
          original.type, original.config ?? {}, selectPeriod(pageKey),
        ) };
        const meta = typeMeta(block.type);
        const label = titleOf(block);
        const deferred = block.type === 'sheet' || block.type === 'excel.cell' ||
          block.type === 'custom.data' || block.type === 'computed.sum';
        let fields: SourceField[] = [];
        if (block.type.startsWith('stock.')) {
          fields = await stockReader(block, selectPeriod(pageKey));
        } else if (block.type.startsWith('stat.')) {
          const selection = cashflowSelection(block, pageKey, availablePages, selectPeriod, sourceFor);
          fields = cashflowFields(await cashReader(selection), block.type === 'stat.custom' && block.config.metric === 'count');
        } else if (block.type === 'cashflow.transactions') {
          const view = transactionSelection(block, pageKey, selectPeriod, sourceFor);
          const value = view ? JSON.stringify(view) : null;
          fields = [
            { name: 'value', label: 'Фильтры операций (JSON)', value, format: 'text' },
            { name: '__txFilters', label: 'Фильтры источника', value, format: 'text' },
          ];
        } else if (!deferred) {
          fields = await fieldsForBlock(block, tenantId, currencyRatesByCode, singleShop);
        }
        const allFields: SourceField[] = [
          ...fields,
          { name: 'label', label: 'Название', value: label },
        ];
        // Для Ozon-блоков проставляем L2-группу (отображается как подзаголовок
        // внутри секции экземпляра в модалке привязок). Прочие блоки идут
        // плоским списком — group остаётся undefined.
        if (block.type.startsWith('unit.ozon-')) {
          decorateOzonGroups(allFields);
        }
        const source = {
          blockId: block.id,
          pageKey,
          pageLabel: pLabel,
          type: block.type,
          typeLabel: meta.label,
          category: meta.category,
          label,
          fields: allFields,
          instanceLabel: buildInstanceLabel({
            type: block.type,
            typeLabel: meta.label,
            label,
            pageLabel: pLabel,
            config: block.config,
          }),
          periodKey: block.type.startsWith('unit.ozon-') ? computePeriodKey(block.config) : null,
        } satisfies SourceBlock;
        if (deferred) formulas.set(source, block.type === 'computed.sum'
          ? { ...block.config, dependencies: block.dependencies } : block.config);
        return source;
      }));
      // Сортировка: по категории (CATEGORY_ORDER), потом по label.
      blocks.sort((a, b) => {
        const r = categoryRank(a.category) - categoryRank(b.category);
        if (r !== 0) return r;
        return a.label.localeCompare(b.label, 'ru');
      });
      return { pageKey, pageLabel: pLabel, blocks };
    }));

    const allPages = [virtualPage, ...pages];
    // A virtual metric is relative to the formula's own page, even when another page is open.
    const usingVirtual = new Set<string>();
    for (const [block, cfg] of formulas) {
      if (JSON.stringify(cfg).includes('__virtual:cashflow.')) usingVirtual.add(block.pageKey);
    }
    const virtuals = new Map<string, SourceBlock[]>();
    await Promise.all([...usingVirtual].map(async (key) => virtuals.set(key, (await virtualFor(key)).blocks)));
    const calculated = formulaSourceFields(allPages.flatMap((page) => page.blocks), formulas, virtuals);
    for (const [source, fields] of calculated) source.fields.unshift(...fields);
    return NextResponse.json({ ok: true, pages: allPages }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    console.error('[api/blocks/sources] GET failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}

// ============================================================================
// Виртуальные источники cashflow.kpi.* для bindings (@__virtual:cashflow.kpi.income.current)
// ============================================================================

async function buildVirtualCashflowPage(
  read: ReturnType<typeof cashflowReader>,
  period: CashflowRequest['period'] | null,
  source: string | null,
): Promise<{
  pageKey: string;
  pageLabel: string;
  blocks: SourceBlock[];
}> {
  const metrics: Array<{ metric: 'income' | 'expense' | 'balance'; label: string }> = [
    { metric: 'income', label: 'Доходы (Cashflow KPI)' },
    { metric: 'expense', label: 'Расходы (Cashflow KPI)' },
    { metric: 'balance', label: 'Баланс (Cashflow KPI)' },
  ];

  const blocks: SourceBlock[] = await Promise.all(
    metrics.map(async ({ metric, label }) => {
      const kpi = await read(period && { period, metric, source });
      const blockId = `__virtual:cashflow.kpi.${metric}`;
      const fields: SourceField[] = [
        { name: 'value', label: 'Сумма', value: kpi?.current ?? null, format: 'money' },
        { name: 'current', label: 'Сумма за период', value: kpi?.current ?? null, format: 'money' },
        { name: 'previous', label: 'Прошлый период', value: kpi?.previous ?? null, format: 'money' },
        { name: 'count', label: 'Кол-во операций', value: kpi?.count ?? null, format: 'number' },
        { name: 'prevCount', label: 'Кол-во операций (прошл.)', value: kpi?.prevCount ?? null, format: 'number' },
        { name: 'deltaPct', label: 'Изменение %', value: kpi?.deltaPct ?? null, format: 'number' },
        { name: 'label', label: 'Название', value: label },
      ];
      return {
        blockId,
        pageKey: '__virtual',
        pageLabel: 'Cashflow (виртуальные)',
        type: 'cashflow.virtual-kpi',
        typeLabel: 'Cashflow KPI',
        category: 'Кэшфлоу',
        label,
        fields,
        instanceLabel: `${label} (виртуальный)`,
        periodKey: null,
      } satisfies SourceBlock;
    }),
  );

  return {
    pageKey: '__virtual',
    pageLabel: 'Движение денег · итоги',
    blocks,
  };
}
