// PURPOSE: GET /api/blocks/sources — каталог доступных источников для cross-block формул.
import { NextResponse } from 'next/server';
import { and, eq, gte, ilike, inArray, sql } from 'drizzle-orm';
import { requireTenantRoute } from '@/lib/auth/guards';
import { db } from '@/lib/db/client';
import { getWorkspaceScope } from '@/lib/workspaces/active';
import { workspaceScopeCondition } from '@/lib/workspaces/queries';
import {
  activeWorkspaceScope,
  isSharedPageKey,
  pageWorkspaceScope,
} from '@/lib/workspaces/scope';
import { blockLayouts } from '@/lib/db/schema/block-layouts';
import { unitEconomicsTabs } from '@/lib/db/schema/unit-economics-tabs';
import { transactions } from '@/lib/db/schema/transactions';
import { loadLayout } from '@/lib/blocks/queries';
import { getCashflowSummary, getCashflowKpi } from '@/lib/cashflow/queries';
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

const DEFAULT_PAGE_KEYS = [
  'dashboard',
  'cashflow',
  'inbox',
  'marketplaces-ozon-dashboard',
  'unit-economics-ozon',
  'unit-economics-ozon-multi',
  'unit-economics-yandex',
  'unit-economics-my-store',
  'warehouse',
];

const PAGE_LABELS: Record<string, string> = {
  dashboard: 'Главная',
  cashflow: 'Кэшфлоу',
  inbox: 'Входящие',
  deadlines: 'Дедлайны',
  taxes: 'Налоги',
  settings: 'Настройки',
  'marketplaces-ozon-dashboard': 'Аналитика Ozon',
  'unit-economics-ozon': 'Юнит-экономика · Ozon',
  'unit-economics-ozon-multi': 'Юнит-экономика · Ozon мульти',
  'unit-economics-yandex': 'Юнит-экономика · Яндекс',
  'unit-economics-my-store': 'Юнит-экономика · Мой магазин',
  warehouse: 'Склад',
};

const TYPE_LABELS: Record<string, { label: string; category: string }> = {
  'stat.income': { label: 'Доходы', category: 'KPI' },
  'stat.expense': { label: 'Списания', category: 'KPI' },
  'stat.balance': { label: 'Баланс', category: 'KPI' },
  'stat.custom': { label: 'Кастомный KPI', category: 'KPI' },
  sheet: { label: 'Таблица', category: 'Таблицы' },
  'excel.cell': { label: 'Excel-ячейка', category: 'Таблицы' },
  'custom.data': { label: 'Данные', category: 'Данные' },
  'computed.sum': { label: 'Вычисление', category: 'Вычисления' },
  'inbox.channel-feed': { label: 'Каналы входящих', category: 'Входящие' },
  'cashflow.top-categories': { label: 'Топ категорий', category: 'Кэшфлоу' },
  'cashflow.transactions': { label: 'Операции', category: 'Кэшфлоу' },
  'cashflow.chart': { label: 'График', category: 'Графики' },
  'navigate.card': { label: 'Навигация', category: 'Навигация' },
  'ai.micro-agent': { label: 'AI агент', category: 'AI' },
  'unit.ozon-calculator': { label: 'Ozon · калькулятор', category: 'Юнит-экономика' },
  'unit.ozon-multi-table': { label: 'Ozon · юнит-таблица', category: 'Юнит-экономика' },
  // Все аналитические Ozon-блоки объединены под общую категорию «Аналитика Ozon»
  // для удобной группировки/сортировки в модалке привязок.
  'unit.ozon-analytics': { label: 'Ozon · аналитика', category: 'Аналитика Ozon' },
  'unit.ozon-kpi': { label: 'Ozon · KPI', category: 'Аналитика Ozon' },
  'unit.ozon-chart': { label: 'Ozon · Динамика', category: 'Аналитика Ozon' },
  'unit.ozon-top-ads': { label: 'Ozon · Топ рекламы', category: 'Аналитика Ozon' },
  'unit.ozon-stock-clusters': { label: 'Ozon · Остатки по типу склада', category: 'Аналитика Ozon' },
  'unit.ozon-warehouse-clusters': { label: 'Ozon · Остатки по кластерам', category: 'Аналитика Ozon' },
  'unit.ozon-search-phrases': { label: 'Ozon · Поисковые фразы', category: 'Аналитика Ozon' },
  'unit.ozon-campaigns': { label: 'Ozon · Кампании', category: 'Аналитика Ozon' },
  'unit.ozon-data-health': { label: 'Ozon · Состояние данных', category: 'Аналитика Ozon' },
  'unit.ozon-abc': { label: 'Ozon · ABC-анализ', category: 'Аналитика Ozon' },
  'unit.ozon-ai-insights': { label: 'Ozon · AI инсайты', category: 'Аналитика Ozon' },
  'unit.yandex-calculator': { label: 'Яндекс · калькулятор', category: 'Юнит-экономика' },
  'unit.my-store-table': { label: 'Мой магазин · таблица', category: 'Юнит-экономика' },
  'currency.rates': { label: 'Курсы валют', category: 'Финансы' },
  'stock.balances': { label: 'Склад · Остатки', category: 'Склад' },
  'stock.docs': { label: 'Склад · Документы', category: 'Склад' },
  'stock.quick-entry': { label: 'Склад · Быстрый ввод', category: 'Склад' },
  'stock.expiry': { label: 'Склад · Сроки годности', category: 'Склад' },
  'stock.gaps': { label: 'Склад · Пробелы', category: 'Склад' },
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

function pageLabel(pageKey: string, customLabels?: Record<string, string>): string {
  if (customLabels?.[pageKey]) return customLabels[pageKey];
  if (PAGE_LABELS[pageKey]) return PAGE_LABELS[pageKey];
  if (pageKey.startsWith('board-')) return 'Доска';
  // v0.22.0: custom unit-economics-вкладки. Если label не найден в БД —
  // fallback на "Юнит-экономика · <hash>".
  if (pageKey.startsWith('unit-economics-custom-')) {
    return `Юнит-экономика · ${pageKey.slice('unit-economics-custom-'.length)}`;
  }
  return pageKey;
}

function typeMeta(type: string): { label: string; category: string } {
  return TYPE_LABELS[type] ?? { label: type, category: 'Другое' };
}

function titleOf(block: BlockInstance): string {
  const cfg = block.config ?? {};
  return String(block.appearance?.title ?? cfg.title ?? typeMeta(block.type).label);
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

function periodStart(period: string | undefined): Date | undefined {
  if (!period || period === 'all_time') return undefined;
  const now = new Date();
  if (period === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
  if (period === 'quarter') return new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1);
  if (period === 'year') return new Date(now.getFullYear(), 0, 1);
  return undefined;
}

async function aggregateCashflow(args: {
  tenantId: string;
  metric: 'income' | 'expense' | 'balance' | 'count';
  period?: string;
  counterparty?: string;
  source?: string;
}): Promise<{ value: number; count: number }> {
  const conds = [eq(transactions.tenantId, args.tenantId)];
  const from = periodStart(args.period);
  if (from) conds.push(gte(transactions.occurredAt, from));
  if (args.counterparty) conds.push(ilike(transactions.counterparty, `%${args.counterparty}%`));
  if (args.source) conds.push(eq(transactions.source, args.source));
  if (args.metric === 'income' || args.metric === 'expense') conds.push(eq(transactions.type, args.metric));

  const rows = await db
    .select({
      type: transactions.type,
      total: sql<number>`coalesce(sum(${transactions.amount}), 0)::bigint`,
      count: sql<number>`count(*)::int`,
    })
    .from(transactions)
    .where(and(...conds))
    .groupBy(transactions.type);

  const income = rows.find((r) => r.type === 'income');
  const expense = rows.find((r) => r.type === 'expense');
  const incomeTotal = Number(income?.total ?? 0);
  const expenseTotal = Number(expense?.total ?? 0);
  const totalCount = (income?.count ?? 0) + (expense?.count ?? 0);

  if (args.metric === 'income') return { value: incomeTotal, count: income?.count ?? 0 };
  if (args.metric === 'expense') return { value: expenseTotal, count: expense?.count ?? 0 };
  if (args.metric === 'balance') return { value: incomeTotal - expenseTotal, count: totalCount };
  return { value: totalCount, count: totalCount };
}

async function fieldsForBlock(
  block: BlockInstance,
  tenantId: string,
  monthlySummary: Awaited<ReturnType<typeof getCashflowSummary>>,
  currencyRatesByCode: Map<string, CurrencyRate>,
): Promise<SourceField[]> {
  if (block.type === 'stat.income') {
    return [
      { name: 'value', label: 'Сумма', value: monthlySummary.incomeTotal, format: 'money' },
      { name: 'count', label: 'Количество операций', value: monthlySummary.incomeCount },
    ];
  }
  if (block.type === 'stat.expense') {
    return [
      { name: 'value', label: 'Сумма', value: monthlySummary.expenseTotal, format: 'money' },
      { name: 'count', label: 'Количество операций', value: monthlySummary.expenseCount },
    ];
  }
  if (block.type === 'stat.balance') {
    return [
      { name: 'value', label: 'Баланс', value: monthlySummary.balance, format: 'money' },
      { name: 'count', label: 'Количество операций', value: monthlySummary.incomeCount + monthlySummary.expenseCount },
    ];
  }
  if (block.type === 'stat.custom') {
    const cfg = block.config ?? {};
    const metric = ['income', 'expense', 'balance', 'count'].includes(String(cfg.metric))
      ? String(cfg.metric) as 'income' | 'expense' | 'balance' | 'count'
      : 'income';
    const result = await aggregateCashflow({
      tenantId,
      metric,
      period: typeof cfg.period === 'string' ? cfg.period : 'month',
      counterparty: typeof cfg.counterparty === 'string' ? cfg.counterparty : undefined,
      source: typeof cfg.source === 'string' ? cfg.source : undefined,
    });
    return [
      { name: 'value', label: metric === 'count' ? 'Количество операций' : 'Сумма', value: result.value, format: metric === 'count' ? 'number' : 'money' },
      { name: 'count', label: 'Количество операций', value: result.count },
    ];
  }
  if (block.type === 'unit.ozon-calculator' || block.type === 'unit.yandex-calculator') {
    const inputs = (block.config?.inputs ?? {}) as Record<string, unknown>;
    const price = Number(inputs.price ?? inputs.sellerPrice ?? 0);
    const stock = Number(inputs.stock ?? 0);
    return [
      { name: 'value', label: 'Цена', value: Math.round(price * 100), format: 'money' },
      { name: 'price', label: 'Цена', value: Math.round(price * 100), format: 'money' },
      { name: 'stock', label: 'Остаток', value: stock, format: 'number' },
      { name: 'profitPerUnit', label: 'Прибыль / ед', value: null, format: 'money' },
      { name: 'profitPerMonth', label: 'Прибыль / мес', value: null, format: 'money' },
      { name: 'margin', label: 'Маржа', value: null, format: 'number' },
      { name: 'roi', label: 'ROI', value: null, format: 'number' },
    ];
  }
  if (block.type === 'unit.ozon-multi-table') {
    const rows = Array.isArray(block.config?.rows) ? (block.config.rows as Array<Record<string, unknown>>) : [];
    const stockTotal = rows.reduce((acc, row) => {
      const inputs = (row.inputs ?? {}) as Record<string, unknown>;
      return acc + Number(inputs.stock ?? 0);
    }, 0);
    return [
      { name: 'value', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'rowsCount', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'stockTotal', label: 'Сумма остатков', value: stockTotal, format: 'number' },
      // Live-вычисляемые на клиенте; здесь — только метки для cross-page picker.
      { name: 'totalProfitMonth', label: 'Прибыль / мес', value: null, format: 'money' },
      { name: 'totalMoneyInGoods', label: 'Деньги в товаре', value: null, format: 'money' },
      { name: 'totalStockValue', label: 'Себестоимость остатка', value: null, format: 'money' },
      { name: 'avgMargin', label: 'Средняя маржа', value: null, format: 'number' },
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
      // Unlike the overview, an unconfigured product block never selects all shops.
      const cfg = OzonAnalyticsBlockConfigSchema.safeParse(config);
      const report = cfg.success && accountId && period
        ? await getProductAnalytics(tenantId, accountId, period, true).catch(() => null) : null;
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
      const values = period ? await getOzonAdValues(type, tenantId, accountId, period).catch(() => null) : null;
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
    const stockTotal = rows.reduce((acc, row) => {
      const values = (row.values ?? {}) as Record<string, unknown>;
      return acc + Number(values.stock ?? 0);
    }, 0);
    return [
      { name: 'value', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'rowsCount', label: 'Товаров', value: rows.length, format: 'number' },
      { name: 'stockTotal', label: 'Сумма остатков', value: stockTotal, format: 'number' },
      { name: 'totalRevenue', label: 'Выручка / мес', value: null, format: 'money' },
      { name: 'totalProfit', label: 'Прибыль / мес', value: null, format: 'money' },
      { name: 'avgMargin', label: 'Средняя маржа', value: null, format: 'number' },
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
  if (block.type === 'stock.balances') {
    // Синхронизированы с useBlockValuePublisher в catalog/stock-balances.tsx.
    // Значения приходят от run-time publisher'а (они зависят от сшивки и
    // остатков Ozon) — здесь только метки и форматы для модалки привязок.
    return [
      { name: 'value', label: 'Деньги в товаре (всего)', value: null, format: 'money' },
      { name: 'stockValueKopecks', label: 'Деньги в товаре (всего)', value: null, format: 'money' },
      { name: 'ledgerValueKopecks', label: 'Деньги на своём складе', value: null, format: 'money' },
      { name: 'itemsCount', label: 'Позиций', value: null, format: 'number' },
      { name: 'totalQty', label: 'Штук всего', value: null, format: 'number' },
      { name: 'lowCount', label: 'Заканчивается', value: null, format: 'number' },
      { name: 'noCostCount', label: 'Без себестоимости', value: null, format: 'number' },
      { name: 'unmatchedCount', label: 'Не сопоставлено', value: null, format: 'number' },
    ];
  }
  if (block.type === 'stock.docs') {
    // Зависят от периода блока → значения от run-time publisher'а.
    return [
      { name: 'value', label: 'Закуплено за период', value: null, format: 'money' },
      { name: 'purchasesKopecks', label: 'Закуплено за период', value: null, format: 'money' },
      { name: 'docsCount', label: 'Приходных документов', value: null, format: 'number' },
      { name: 'rowsCount', label: 'Документов в ленте', value: null, format: 'number' },
      // mpShortageKopecks ВХОДИТ в lossKopecks (обе ноги — kind='writeoff'):
      // подписи обязаны это показывать, иначе в KPI их сложат и задвоят
      // недостачу. Непересекающаяся пара — otherLossKopecks + mpShortageKopecks.
      {
        name: 'lossKopecks',
        label: 'Потери за период (всего)',
        value: null,
        format: 'money',
      },
      {
        name: 'mpShortageKopecks',
        label: 'в том числе съедено маркетплейсом',
        value: null,
        format: 'money',
      },
      {
        name: 'otherLossKopecks',
        label: 'Потери без маркетплейса',
        value: null,
        format: 'money',
      },
      {
        name: 'salesCogsKopecks',
        label: 'Себестоимость проданного (WB/ЯМ)',
        value: null,
        format: 'money',
      },
    ];
  }
  if (block.type === 'stock.quick-entry') {
    // Синхронизированы с useBlockValuePublisher в catalog/stock-quick-entry.tsx.
    return [
      { name: 'value', label: 'Закуплено сегодня', value: null, format: 'money' },
      { name: 'purchasedTodayKopecks', label: 'Закуплено сегодня', value: null, format: 'money' },
      { name: 'docsToday', label: 'Документов за сегодня', value: null, format: 'number' },
      { name: 'draftsCount', label: 'Черновиков', value: null, format: 'number' },
    ];
  }
  if (block.type === 'stock.expiry') {
    // Синхронизированы с useBlockValuePublisher в catalog/stock-expiry.tsx.
    return [
      // «Деньги под риском» ВКЛЮЧАЮТ просрочку — иначе в kpi.grid эти две суммы
      // складывают и получают двойной счёт просроченного товара.
      {
        name: 'value',
        label: 'Деньги под риском (с просрочкой)',
        value: null,
        format: 'money',
      },
      {
        name: 'expiringValueKopecks',
        label: 'Деньги под риском (с просрочкой)',
        value: null,
        format: 'money',
      },
      {
        name: 'expiredValueKopecks',
        label: 'в том числе в просрочке',
        value: null,
        format: 'money',
      },
      { name: 'expiredCount', label: 'Просроченных партий', value: null, format: 'number' },
      { name: 'criticalCount', label: 'Партий горит', value: null, format: 'number' },
      { name: 'soonCount', label: 'Партий на радаре', value: null, format: 'number' },
      {
        name: 'noCostCount',
        label: 'Партий без себестоимости',
        value: null,
        format: 'number',
      },
    ];
  }
  if (block.type === 'stock.gaps') {
    // Зависят от периода блока → значения от run-time publisher'а.
    return [
      { name: 'value', label: 'Выручка мимо себестоимости', value: null, format: 'money' },
      {
        name: 'quarantineRevenueKopecks',
        label: 'Выручка мимо себестоимости',
        value: null,
        format: 'money',
      },
      {
        name: 'unlinkedRevenueKopecks',
        label: 'Выручка продаж без сшивки',
        value: null,
        format: 'money',
      },
      {
        name: 'withoutCostRevenueKopecks',
        label: 'Выручка продаж без себестоимости',
        value: null,
        format: 'money',
      },
      { name: 'gapsCount', label: 'Всего пробелов', value: null, format: 'number' },
      { name: 'unmatchedCount', label: 'Позиций без товара', value: null, format: 'number' },
      { name: 'noCostItemsCount', label: 'Товаров без себестоимости', value: null, format: 'number' },
      { name: 'negativeCount', label: 'Отрицательных остатков', value: null, format: 'number' },
      {
        name: 'uncoveredCount',
        label: 'Движений без покрытия',
        value: null,
        format: 'number',
      },
      { name: 'uncoveredQty', label: 'Штук без покрытия', value: null, format: 'number' },
    ];
  }
  if (block.type === 'cashflow.transactions') {
    // Источник для cashflow-консьюмеров (KPI/chart/top-categories/kpi.grid).
    // Возвращаем (а) сериализованный txFilters — это «view» блока: period +
    // type + source + counterparty + categoryName. Используется cross-page
    // bindings: консьюмер на другой странице, привязанный к этому tx-блоку,
    // читает эти фильтры и применяет к своему запросу.
    const cfg = (block.config ?? {}) as Record<string, unknown>;
    const txFilters = JSON.stringify({
      period: cfg.defaultPeriodOverride ?? null,
      type:
        cfg.defaultType === 'income' ||
        cfg.defaultType === 'expense'
          ? cfg.defaultType
          : null,
      source:
        cfg.defaultSourceOverride === undefined
          ? null
          : (cfg.defaultSourceOverride ?? null),
      counterparty:
        typeof cfg.defaultCounterparty === 'string' && cfg.defaultCounterparty
          ? cfg.defaultCounterparty
          : null,
      categoryName:
        typeof cfg.defaultCategoryName === 'string' && cfg.defaultCategoryName
          ? cfg.defaultCategoryName
          : null,
    });
    return [
      { name: 'value', label: 'txFilters (JSON)', value: txFilters, format: 'text' },
      { name: '__txFilters', label: 'txFilters (для cross-page binding)', value: txFilters, format: 'text' },
    ];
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
    const selectPeriod = dashboardPeriodSelector(new URL(req.url).search, OZON_DASHBOARD);
    if (!selectPeriod) return NextResponse.json({ ok: false, error: 'Некорректный период Ozon.' }, { status: 400 });
    const { tenantId, userId } = tenant.ctx;

    // Изоляция кабинетов: источники — только страницы АКТИВНОГО воркспейса
    // (+ ОБЩИЕ 'board-*' из default-кабинета). Cross-workspace @-ссылки запрещены.
    const scope = await getWorkspaceScope(tenantId, userId);
    const activeScope = activeWorkspaceScope(scope);

    const savedRows = await db
      .select({ pageKey: blockLayouts.pageKey, workspaceId: blockLayouts.workspaceId })
      .from(blockLayouts)
      .where(
        and(
          eq(blockLayouts.tenantId, tenantId),
          eq(blockLayouts.userId, userId),
          inArray(blockLayouts.workspaceId, [scope.activeId, scope.defaultId]),
        ),
      );
    const saved = savedRows.filter(
      (r) => r.workspaceId === scope.activeId || isSharedPageKey(r.pageKey),
    );

    // v0.22.0: custom unit-economics-вкладки — динамические pageKeys + labels.
    // Вкладки per-workspace (Этап 3) → берём только вкладки активного кабинета.
    const unitTabsList = await db
      .select({
        pageKey: unitEconomicsTabs.pageKey,
        label: unitEconomicsTabs.label,
      })
      .from(unitEconomicsTabs)
      .where(
        and(
          eq(unitEconomicsTabs.tenantId, tenantId),
          eq(unitEconomicsTabs.userId, userId),
          workspaceScopeCondition(unitEconomicsTabs.workspaceId, activeScope),
        ),
      );
    const customLabels: Record<string, string> = {};
    for (const t of unitTabsList) {
      customLabels[t.pageKey] = t.label;
    }

    const pageKeys: string[] = Array.from(
      new Set([
        ...DEFAULT_PAGE_KEYS,
        ...unitTabsList.map((t) => t.pageKey),
        ...saved.map((r) => r.pageKey),
      ]),
    );
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const [monthlySummary, currencyRatesList] = await Promise.all([
      getCashflowSummary(tenantId, monthStart),
      getCurrencyRates().catch(() => {
        console.error('[blocks/sources] Currency rates unavailable');
        return [] as CurrencyRate[];
      }),
    ]);
    const currencyRatesByCode = new Map(currencyRatesList.map((r) => [r.code, r]));

    // Виртуальная страница `__virtual` — содержит cashflow KPI как «псевдо-блоки»
    // (income/expense/balance). Любой блок на любой странице может биндиться
    // на них по refs `@__virtual:cashflow.kpi.{metric}.{field}`.
    const virtualPage = await buildVirtualCashflowPage(tenantId);

    const formulas = new Map<SourceBlock, Record<string, unknown>>();
    const pages = await Promise.all(pageKeys.map(async (pageKey) => {
      const pageScope = pageWorkspaceScope(scope, pageKey);
      const layout = await loadLayout({
        tenantId,
        userId,
        pageKey,
        workspaceId: pageScope.workspaceId,
        workspaceTemplate: pageScope.template,
      });
      const blocks = await Promise.all(layout.blocks.map(async (original) => {
        const block = { ...original, config: effectiveOzonConfig(
          original.type, original.config ?? {}, selectPeriod(pageKey),
        ) };
        const meta = typeMeta(block.type);
        const label = titleOf(block);
        const pLabel = pageLabel(pageKey, customLabels);
        const deferred = block.type === 'sheet' || block.type === 'excel.cell' ||
          block.type === 'custom.data' || block.type === 'computed.sum';
        const fields = deferred ? [] : await fieldsForBlock(block, tenantId, monthlySummary, currencyRatesByCode);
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
      return { pageKey, pageLabel: pageLabel(pageKey, customLabels), blocks };
    }));

    const allPages = [virtualPage, ...pages];
    const calculated = formulaSourceFields(allPages.flatMap((page) => page.blocks), formulas);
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

async function buildVirtualCashflowPage(tenantId: string): Promise<{
  pageKey: string;
  pageLabel: string;
  blocks: SourceBlock[];
}> {
  // Период по умолчанию для виртуальных значений — MTD. Для cross-page
  // bindings без явного period параметра используем MTD как baseline.
  // (Когда блок-потребитель на cashflow-странице — он на клиенте получит
  // актуальные значения через VirtualSourcesBridge, который слушает
  // page-level period+source.)
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

  const metrics: Array<{ metric: 'income' | 'expense' | 'balance'; label: string }> = [
    { metric: 'income', label: 'Доходы (Cashflow KPI)' },
    { metric: 'expense', label: 'Расходы (Cashflow KPI)' },
    { metric: 'balance', label: 'Баланс (Cashflow KPI)' },
  ];

  const blocks: SourceBlock[] = await Promise.all(
    metrics.map(async ({ metric, label }) => {
      let kpi: Awaited<ReturnType<typeof getCashflowKpi>> | null;
      try {
        kpi = await getCashflowKpi({
          tenantId,
          metric,
          from: monthStart,
          to: monthEnd,
        });
      } catch {
        console.error('[blocks/sources] Cashflow data unavailable');
        kpi = null;
      }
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
    pageLabel: 'Cashflow (виртуальные источники)',
    blocks,
  };
}
