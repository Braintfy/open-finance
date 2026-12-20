// PURPOSE: Типы, конфиг-схема и pure-логика для блока unit.ozon-ai-insights.
// Выделено в отдельный (НЕ 'use client') файл, чтобы server-side (DB schema,
// queries, API route) и client-блок импортировали общие типы и rule-based
// генераторы без циклической зависимости с React-компонентом.

import { formatAnalyticsPercent } from '@/lib/marketplaces/ozon/analytics-values';
import { z } from 'zod';
import { addDays, diffDays, isIsoDate, mskDayOf } from '@/lib/metrics/period';
import { formatPeriodDates, parsePeriodValue } from '@/lib/blocks/analytics-period';
import type { OzonKpiResponse } from '@/app/api/marketplaces/ozon/kpi/route';
import type { OzonAnalyticsResponse } from '@/app/api/marketplaces/analytics/ozon/route';

export type InsightType = 'positive' | 'warning' | 'danger' | 'info';

export type InsightCategory =
  | 'revenue'
  | 'ads'
  | 'products'
  | 'stock'
  | 'returns'
  | 'general';

/**
 * Классификация для tabs-фильтра (как в yoolip): что делать пользователю.
 * action — требует действия сейчас; observation — мониторить;
 * opportunity — точка роста; info — нейтральный факт.
 */
export type InsightKind = 'action' | 'observation' | 'opportunity' | 'info';

/** Рекомендация в стиле yoolip: что сделать + основание + ожидаемый эффект. */
export type InsightRecommendation = {
  action: string;
  basis: string;
  expectedEffect: string;
};

export type Insight = {
  type: InsightType;
  /** Категория для группировки в раскрываемые модули. */
  category: InsightCategory;
  /** Класс для tabs-фильтра. Если не задан — выводится из type. */
  kind?: InsightKind;
  title: string;
  description: string;
  /** Короткая метрика-бейдж, напр. «ДРР 34%». */
  metric?: string;
  /** Приоритет: 1 — высокий, 3 — низкий. Используется для сортировки. */
  priority?: 1 | 2 | 3;
  /** Артикул/SKU товара для per-SKU инсайтов. */
  sku?: string;
  /** Название товара для per-SKU инсайтов. */
  productName?: string;
  /** Короткие пилюли-теги, напр. «Реклама без заказов 3+ дня». */
  tags?: string[];
  /** Структурированная рекомендация (раскрывается в карточке). */
  recommendation?: InsightRecommendation;
};

/** Один ИИ-сгенерированный отчёт (хранится в БД). */
export type AiInsightReport = {
  id: string;
  /** Время сохранения на сервере. */
  createdAt: string;
  periodKey: string | null;
  model: string | null;
  /** Executive summary (2-4 предложения). */
  summary: string;
  insights: Insight[];
};

export type MetricTone = 'good' | 'warning' | 'danger' | 'neutral';

/** Числовой показатель для секции «Показатели». */
export type InsightMetric = {
  key: string;
  label: string;
  /** Уже отформатированное значение. */
  value: string;
  tone?: MetricTone;
  hint?: string;
};

export const INSIGHT_CATEGORY_META: Record<
  InsightCategory,
  { label: string; order: number }
> = {
  revenue: { label: 'Оплачено покупателями', order: 1 },
  ads: { label: 'Реклама', order: 2 },
  products: { label: 'Товары', order: 3 },
  stock: { label: 'Остатки', order: 4 },
  returns: { label: 'Возвраты', order: 5 },
  general: { label: 'Общее', order: 6 },
};

export const INSIGHT_KIND_META: Record<
  InsightKind,
  { label: string; order: number }
> = {
  action: { label: 'Действие', order: 1 },
  observation: { label: 'Наблюдение', order: 2 },
  opportunity: { label: 'Возможности', order: 3 },
  info: { label: 'Инфо', order: 4 },
};

/** Класс инсайта для tabs: явный kind, иначе выводим из type. */
export function resolveInsightKind(ins: Insight): InsightKind {
  if (ins.kind) return ins.kind;
  if (ins.type === 'danger') return 'action';
  if (ins.type === 'warning') return 'observation';
  if (ins.type === 'positive') return 'opportunity';
  return 'info';
}

export const OZON_AI_INSIGHTS_MAX_REPORTS = 10;

export const OzonAiInsightsBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodMode: z.enum(['global', 'override']).optional(),
  periodPreset: z
    .enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom'])
    .default('30d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
  /** Показывать секцию числовых показателей. */
  showMetrics: z.boolean().default(true),
  /** Состояние раскрытия модулей (ключ → открыт). Persist per-user. */
  expandedModules: z.record(z.string(), z.boolean()).default({}),
  /** Активный tab-фильтр авто-инсайтов. 'all' | InsightKind. Persist per-user. */
  insightTab: z
    .enum(['all', 'action', 'observation', 'opportunity', 'info'])
    .default('all'),
});

export type OzonAiInsightsBlockConfig = z.infer<typeof OzonAiInsightsBlockConfigSchema>;

export function parseOzonAiInsightsConfig(raw: unknown): OzonAiInsightsBlockConfig {
  return OzonAiInsightsBlockConfigSchema.parse(raw ?? {});
}

/** Русская плюрализация (1 товар / 2 товара / 5 товаров). */
export function pluralize(n: number, forms: [string, string, string]): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return forms[0];
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return forms[1];
  return forms[2];
}

function fmtRub(value: number): string {
  return value.toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₽';
}

type Range = { fromDate: string; toDateExclusive: string };
type Coverage = {
  requested: number;
  days: number;
  rejected: number;
  adsDays?: number;
  reversedRub?: number;
  reversedUnits?: number;
};

function complete(c: Coverage) {
  return c.requested > 0 && c.days === c.requested && c.rejected === 0;
}

export function reportPeriodKey(period: Range): string {
  return 'custom:' + period.fromDate + ':' + addDays(period.toDateExclusive, -1);
}

/** New reports always store an inclusive calendar range, even for relative page presets. */
export function validReportPeriodKey(key: string): boolean {
  const match = key.match(/^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/);
  return !!match && !!parsePeriodValue({ preset: 'custom', customFrom: match[1], customTo: match[2] }, 400);
}

export function reportPeriodLabel(key: string | null): string {
  const dates = key?.match(/^custom:(\d{4}-\d{2}-\d{2})(?:T00:00:00\.000Z)?:(\d{4}-\d{2}-\d{2})(?:T00:00:00\.000Z)?$/);
  if (dates) {
    const value = parsePeriodValue({ preset: 'custom', customFrom: dates[1], customTo: dates[2] });
    if (value) return formatPeriodDates(value) + ' · МСК';
  }
  // A relative preset was resolved on generation, which may differ from the save date.
  return 'Точные даты периода не сохранены';
}

export function reportTimeLabel(iso: string) {
  const d = new Date(iso);
  return Number.isFinite(d.getTime())
    ? d.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' }) + ' МСК'
    : 'Дата неизвестна';
}

const money = z.number().finite();
const count = z.number().int().nonnegative();
const selection = z.object({
  fromDate: z.string().refine(isIsoDate),
  toDateExclusive: z.string().refine(isIsoDate),
  requested: count.min(1).max(400),
  days: count,
  rejected: z.literal(0),
  revenueRub: money,
  soldUnits: z.number().int(),
}).strict().refine((x) => x.days === x.requested && isIsoDate(x.fromDate) &&
  isIsoDate(x.toDateExclusive) && diffDays(x.fromDate, x.toDateExclusive) === x.requested);

/** Allowlist shared by the local preview and generation endpoint. Never include catalog text. */
export const OzonInsightSnapshotSchema = z.object({
  current: selection,
  previous: selection.optional(),
  refundsRub: money,
  afterRefundsRub: money,
  returnedUnits: count.optional(),
  reversedRub: money.optional(),
  reversedUnits: count.optional(),
  ads: z.object({ days: count, spendRub: money }).strict().optional(),
  productsWithSales: count.optional(),
  inProgress: z.boolean(),
}).strict().refine((s) => (!s.ads || s.ads.days === s.current.requested) &&
  (!s.previous || (!s.inProgress && s.previous.requested === s.current.requested &&
    s.previous.toDateExclusive === s.current.fromDate && s.previous.revenueRub >= 0 && s.previous.soldUnits >= 0 &&
    s.current.revenueRub >= 0 && s.current.soldUnits >= 0)) &&
  Math.abs(s.afterRefundsRub - (s.current.revenueRub - s.refundsRub)) < 0.005);

export type OzonInsightSnapshot = z.infer<typeof OzonInsightSnapshotSchema>;

export const OzonInsightRequestSchema = z.object({
  consent: z.literal(true),
  snapshot: OzonInsightSnapshotSchema,
  userQuery: z.string().trim().max(1000).optional(),
}).strict();

function equalMoney(a: number, b: number) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.round(a * 100) === Math.round(b * 100);
}

function summaryFor(period: Range, c: Coverage, revenueRub: number, soldUnits: number) {
  const { fromDate, toDateExclusive } = period;
  return { fromDate, toDateExclusive, days: c.days, requested: c.requested, rejected: c.rejected, revenueRub, soldUnits };
}

export function ozonInsightSnapshot(
  kpi: OzonKpiResponse,
  analytics: OzonAnalyticsResponse,
  now = new Date(),
): OzonInsightSnapshot | null {
  const c: Coverage = kpi.coverage;
  const productCoverage: Coverage = analytics.coverage;
  const current: OzonKpiResponse['current'] & {
    returnedUnits?: number;
    refundsRub?: number;
    afterRefundsRub?: number;
  } = kpi.current;
  const t = analytics.totals;
  const { fromDate, toDateExclusive } = kpi.period;
  if (!complete(c) || !complete(productCoverage) || productCoverage.requested !== c.requested ||
      fromDate !== analytics.period.fromDate || toDateExclusive !== analytics.period.toDateExclusive ||
      current.orders !== t.soldUnits || !equalMoney(current.revenueRub, t.revenueRub) ||
      !equalMoney(current.refundsRub ?? NaN, t.refundsRub) ||
      !equalMoney(current.afterRefundsRub ?? NaN, t.afterRefundsRub)) return null;
  const inProgress = toDateExclusive > mskDayOf(now);
  const prev = kpi.previousCoverage;
  const canCompare = !inProgress && complete(prev) && prev.requested === c.requested &&
    isIsoDate(kpi.previousRange.fromDate) && isIsoDate(kpi.previousRange.toDateExclusive) &&
    diffDays(kpi.previousRange.fromDate, kpi.previousRange.toDateExclusive) === c.requested &&
    kpi.previousRange.toDateExclusive === fromDate && kpi.previous.revenueRub >= 0 && kpi.previous.orders >= 0 &&
    current.revenueRub >= 0 && current.orders >= 0;
  const adsComplete = c.adsDays === c.requested && productCoverage.adsDays === c.requested &&
    (kpi.adsSource === 'expense' || kpi.adsSource === 'performance') &&
    kpi.adsSource === analytics.adsSource && equalMoney(current.adsRub, t.adsRub);
  const parsed = OzonInsightSnapshotSchema.safeParse({
    current: summaryFor(kpi.period, c, current.revenueRub, current.orders),
    previous: canCompare
      ? summaryFor(kpi.previousRange, prev, kpi.previous.revenueRub, kpi.previous.orders)
      : undefined,
    refundsRub: t.refundsRub,
    afterRefundsRub: t.afterRefundsRub,
    returnedUnits: current.returnedUnits,
    reversedRub: c.reversedRub,
    reversedUnits: c.reversedUnits,
    ads: adsComplete ? { days: c.adsDays, spendRub: current.adsRub } : undefined,
    productsWithSales: analytics.coverage.unmatched === 0 ? t.productsWithSales : undefined,
    inProgress,
  });
  return parsed.success ? parsed.data : null;
}

/** Aggregate data only. This is also the exact text previewed before the user opts in. */
export function buildInsightContext(s: OzonInsightSnapshot): string {
  const lines = [
    'Данные Ozon за ' + reportPeriodLabel(reportPeriodKey(s.current)),
    s.inProgress ? 'Период ещё не завершён. Данные предварительные.' : 'Период завершён.',
    'Оплаты за вычетом отмен доставки ' + fmtRub(s.current.revenueRub) + ', продажи с учётом отмен ' + s.current.soldUnits + ' шт.',
    'Возвращено покупателям ' + fmtRub(s.refundsRub) +
      (s.returnedUnits == null ? '.' : ', возвраты товаров ' + s.returnedUnits + ' шт.'),
    'После возвратов ' + fmtRub(s.afterRefundsRub) + '. Себестоимость и прибыль за период не рассчитаны.',
  ];
  if (s.reversedUnits || s.reversedRub) {
    lines.push('Сторно при отмене доставки уже учтено в оплатах и количестве' +
      (s.reversedRub != null ? ' (' + fmtRub(s.reversedRub) + ')' : '') + '.');
  }
  if (s.previous) {
    lines.push('За ' + reportPeriodLabel(reportPeriodKey(s.previous)) + ' оплачено ' +
      fmtRub(s.previous.revenueRub) + ', продано ' + s.previous.soldUnits + ' шт.');
  }
  if (s.ads) {
    lines.push('Расходы на рекламу по магазину ' + fmtRub(s.ads.spendRub) + '. Связь оплат с рекламой не установлена.');
  }
  if (s.productsWithSales != null) lines.push('Позиций с продажами ' + s.productsWithSales + '.');
  return lines.join('\n');
}

export function computeInsightMetrics(kpi: OzonKpiResponse, analytics: OzonAnalyticsResponse): InsightMetric[] {
  const s = ozonInsightSnapshot(kpi, analytics);
  if (!s) return [];
  const metrics: InsightMetric[] = [
    { key: 'revenue', label: 'Оплаты', value: fmtRub(s.current.revenueRub) },
    { key: 'refunds', label: 'Возвраты', value: fmtRub(s.refundsRub) },
    { key: 'afterRefunds', label: 'После возвратов', value: fmtRub(s.afterRefundsRub) },
    { key: 'sold', label: s.current.soldUnits < 0 ? 'Продажи с отменами' : 'Продано', value: s.current.soldUnits.toLocaleString('ru-RU') + ' шт.' },
    { key: 'ads', label: 'Реклама', value: s.ads ? fmtRub(s.ads.spendRub) : '—' },
    { key: 'drr', label: 'ДРР магазина', value: s.ads && s.current.revenueRub > 0
      ? formatAnalyticsPercent((s.ads.spendRub / s.current.revenueRub) * 100) : '—' },
  ];
  return metrics;
}

/** Local explanations are deterministic. They never trigger a model request. */
export function generateInsights(kpi: OzonKpiResponse, analytics: OzonAnalyticsResponse): Insight[] {
  const s = ozonInsightSnapshot(kpi, analytics);
  const c: Coverage = kpi.coverage;
  if (!s) {
    const a = analytics.coverage;
    const detail = !complete(c) || !complete(a)
      ? 'Дней с начислениями ' + Math.min(c.days, a.days) + ' из ' + c.requested +
        '. Пропущено строк ' + Math.max(c.rejected, a.rejected) + '. Проверьте синхронизацию начислений.'
      : 'Сводка и таблица товаров расходятся. Обновите данные после завершения синхронизации.';
    return [{ type: 'warning', category: 'general', kind: 'action', title: 'Нужно проверить данные', description: detail }];
  }
  const facts: Insight[] = [];
  if (s.inProgress && s.current.revenueRub > 0 && s.current.soldUnits >= 0) {
    facts.push({ type: 'info', category: 'revenue', title: 'Оплаты покупателей за период · ' + fmtRub(s.current.revenueRub),
      description: 'Продано ' + s.current.soldUnits + ' шт. Для сравнения выберите завершённые дни.' });
  }
  if (s.current.soldUnits < 0 || s.current.revenueRub < 0) {
    facts.push({ type: 'info', category: 'returns', title: 'Отмены превысили продажи',
      description: 'Сторно при отмене доставки может относиться к продаже из более раннего периода. Показан итог с учётом отмен.' });
  } else if (s.previous) {
    const delta = Math.round((s.current.revenueRub - s.previous.revenueRub) * 100) / 100;
    facts.push({
      type: 'info', category: 'revenue', kind: 'observation',
      title: delta === 0 ? 'Сумма оплат не изменилась' : 'Оплаты ' + (delta > 0 ? 'выросли' : 'снизились') +
        ' на ' + fmtRub(Math.abs(delta)),
      description: 'За ' + reportPeriodLabel(reportPeriodKey(s.previous)) + ' покупатели оплатили ' +
        fmtRub(s.previous.revenueRub) + '. Количество проданных единиц за этот период ' + s.previous.soldUnits + '.',
    });
  } else if (!s.inProgress) {
    facts.push({ type: 'info', category: 'revenue', title: 'Нет сопоставимого прошлого периода',
      description: 'Для сравнения нужны полные начисления за оба периода одинаковой длины.' });
  }
  if (s.reversedUnits || s.reversedRub) {
    facts.push({ type: 'info', category: 'returns', title: 'Отмены доставки уже учтены',
      description: 'Сторно продаж' + (s.reversedUnits != null ? ' ' + s.reversedUnits + ' шт.' : '') +
        (s.reversedRub != null ? ' на ' + fmtRub(s.reversedRub) : '') + ' повторно не вычитается.' });
  }
  if (s.refundsRub > 0 || s.returnedUnits) {
    facts.push({ type: 'info', category: 'returns', title: 'Покупателям вернули ' + fmtRub(s.refundsRub),
      description: (s.returnedUnits == null ? '' : 'Вернулось ' + s.returnedUnits + ' шт. ') +
        'После возвратов осталось ' + fmtRub(s.afterRefundsRub) + '. Возвраты могут относиться к более ранним продажам.' });
  }
  if (s.current.soldUnits === 0 && s.current.revenueRub === 0) {
    facts.push({ type: 'info', category: 'revenue', title: 'Сумма оплат за период равна нулю',
      description: 'Начисления есть за все дни. Продажи учтены за вычетом отмен доставки.' });
  }
  if (!s.ads) {
    const a: Coverage = analytics.coverage;
    const covered = c.adsDays != null && a.adsDays != null ? Math.min(c.adsDays, a.adsDays) : null;
    const reason = covered === c.requested
      ? 'Не удалось подтвердить сумму расходов по двум отчётам.'
      : 'Дней с данными о рекламе ' + (covered ?? '—') + ' из ' + c.requested + '.';
    facts.push({ type: 'warning', category: 'ads', title: 'Нужна сверка рекламы',
      description: reason + ' До сверки с отчётом Ozon расходы и ДРР скрыты.' });
  } else if (s.ads.spendRub > 0) {
    facts.push({ type: 'info', category: 'ads', title: 'На рекламу потрачено ' + fmtRub(s.ads.spendRub),
      description: s.current.revenueRub > 0
        ? 'ДРР рассчитана по всем оплатам магазина до возвратов. По ней нельзя определить, какие покупки принесла реклама.'
        : 'Сумма оплат с учётом отмен не положительна. Рассчитать ДРР нельзя.' });
  }
  if (analytics.coverage.unmatched > 0) {
    facts.push({ type: 'warning', category: 'products', title: 'Часть продаж не связана с каталогом',
      description: 'Позиций без соответствия ' + analytics.coverage.unmatched +
        '. Сверьте артикулы. В общей сумме магазина эти оплаты учтены.' });
  }
  if (analytics.coverage.missingCosts > 0) {
    facts.push({ type: 'warning', category: 'products', kind: 'action', title: 'Заполните себестоимость',
      description: 'Позиций без себестоимости ' + analytics.coverage.missingCosts + '. Для расчёта прибыли нужны также комиссии и услуги.' });
  }
  if (!facts.length) {
    facts.push({ type: 'info', category: 'revenue', title: 'Оплаты за период · ' + fmtRub(s.current.revenueRub),
      description: 'Продано ' + s.current.soldUnits + ' шт. После возвратов осталось ' + fmtRub(s.afterRefundsRub) + '.' });
  }
  return facts;
}

/** Группировка инсайтов по категории (для раскрываемых модулей). */
export function groupInsightsByCategory(
  insights: Insight[],
): Array<{ category: InsightCategory; label: string; items: Insight[] }> {
  const map = new Map<InsightCategory, Insight[]>();
  for (const ins of insights) {
    const arr = map.get(ins.category) ?? [];
    arr.push(ins);
    map.set(ins.category, arr);
  }
  return Array.from(map.entries())
    .map(([category, items]) => ({
      category,
      label: INSIGHT_CATEGORY_META[category].label,
      items,
    }))
    .sort((a, b) => INSIGHT_CATEGORY_META[a.category].order - INSIGHT_CATEGORY_META[b.category].order);
}

/** Catalog stock fields default to zero on missing input. Ask for a check, never claim a stockout. */
export function generatePerSkuInsights(analytics: OzonAnalyticsResponse, limit = 3): Insight[] {
  if (!complete(analytics.coverage) || analytics.coverage.unmatched !== 0) return [];
  const rows = analytics.rows
    .filter((r) => r.soldUnits > 0 && r.stockMarketplace === 0 && r.stockOwn === 0)
    .sort((a, b) => b.soldUnits - a.soldUnits);
  return rows.slice(0, limit).map((r) => ({
    type: 'warning', kind: 'action', category: 'stock',
    title: 'Проверьте остаток · ' + (r.article || r.sku || r.name || 'Товар').slice(0, 65),
    description: 'За период продано ' + r.soldUnits + ' шт. В каталоге остаток нулевой или не указан.',
  }));
}

export function generateAllInsights(kpi: OzonKpiResponse, analytics: OzonAnalyticsResponse): Insight[] {
  const base = generateInsights(kpi, analytics);
  return ozonInsightSnapshot(kpi, analytics) ? [...base, ...generatePerSkuInsights(analytics)] : base;
}

/** Tabs-фильтр: вкладки kind со счётчиками (как yoolip). */
export function buildInsightTabs(
  insights: Insight[],
): Array<{ key: 'all' | InsightKind; label: string; count: number }> {
  const counts: Record<InsightKind, number> = {
    action: 0,
    observation: 0,
    opportunity: 0,
    info: 0,
  };
  for (const ins of insights) counts[resolveInsightKind(ins)] += 1;
  const tabs: Array<{ key: 'all' | InsightKind; label: string; count: number }> = [
    { key: 'all', label: 'Все', count: insights.length },
  ];
  (Object.keys(INSIGHT_KIND_META) as InsightKind[])
    .sort((a, b) => INSIGHT_KIND_META[a].order - INSIGHT_KIND_META[b].order)
    .forEach((k) => {
      if (counts[k] > 0) tabs.push({ key: k, label: INSIGHT_KIND_META[k].label, count: counts[k] });
    });
  return tabs;
}

/** Фильтрация инсайтов по выбранному tab. */
export function filterInsightsByTab(
  insights: Insight[],
  tab: 'all' | InsightKind,
): Insight[] {
  if (tab === 'all') return insights;
  return insights.filter((ins) => resolveInsightKind(ins) === tab);
}

// ─────────────────────────────────────────────────────────────────────────────
// Парсинг ответа ИИ (контракт — один JSON-объект { summary, insights[] }).
// Pure-функция: тестируется в scripts/test-ozon-ai-insights-parse.ts и
// используется клиентской модалкой OzonAiInsightsDialog.
// ─────────────────────────────────────────────────────────────────────────────

/** Результат парсинга ответа ИИ. */
export type ParsedAiReport = { summary: string; insights: Insight[] };

const VALID_INSIGHT_TYPES = new Set<string>(['positive', 'warning', 'danger', 'info']);
const VALID_INSIGHT_CATEGORIES = new Set<string>([
  'revenue',
  'ads',
  'products',
  'stock',
  'returns',
  'general',
]);
const VALID_INSIGHT_KINDS = new Set<string>(['action', 'observation', 'opportunity', 'info']);

function clampStr(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() ? v.slice(0, max) : undefined;
}

function parseRecommendation(v: unknown): InsightRecommendation | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, unknown>;
  const action = clampStr(r.action, 300);
  const basis = clampStr(r.basis, 500);
  const expectedEffect = clampStr(r.expectedEffect, 500);
  if (!action && !basis && !expectedEffect) return undefined;
  return { action: action ?? '', basis: basis ?? '', expectedEffect: expectedEffect ?? '' };
}

/** Безопасный JSON.parse → объект-запись или null. */
function safeParseObj(s: string): Record<string, unknown> | null {
  try {
    const o: unknown = JSON.parse(s);
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Подстрока сбалансированного {…}-объекта начиная с openIdx (там должна быть `{`).
 * Уважает строки и escape. Возвращает [slice, endIndex] или null, если объект
 * не закрылся (усечённый ответ модели).
 */
function balancedObjectAt(text: string, openIdx: number): [string, number] | null {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return [text.slice(openIdx, i + 1), i];
    }
  }
  return null;
}

/** Все валидные top-level JSON-объекты в тексте (во вложенные не спускаемся). */
function* topLevelObjects(text: string): Generator<Record<string, unknown>> {
  let incomplete = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    const bal = balancedObjectAt(text, i);
    if (!bal) {
      if (++incomplete >= 16) break;
      continue;
    }
    i = bal[1]; // перепрыгнуть за объект, чтобы не дублировать вложенные
    const obj = safeParseObj(bal[0]);
    if (obj) yield obj;
  }
}

/** Распарсить один инсайт из произвольного объекта. Требует непустой title. */
function parseInsight(r: Record<string, unknown>): Insight | null {
  const title = typeof r.title === 'string' ? r.title : '';
  if (!title) return null;
  const type = String(r.type ?? 'info');
  const category = String(r.category ?? 'general');
  const kind =
    typeof r.kind === 'string' && VALID_INSIGHT_KINDS.has(r.kind) ? (r.kind as InsightKind) : undefined;
  const tags = Array.isArray(r.tags)
    ? r.tags
        .filter((t): t is string => typeof t === 'string' && !!t.trim())
        .map((t) => t.slice(0, 60))
        .slice(0, 4)
    : undefined;
  return {
    type: (VALID_INSIGHT_TYPES.has(type) ? type : 'info') as InsightType,
    category: (VALID_INSIGHT_CATEGORIES.has(category) ? category : 'general') as InsightCategory,
    kind,
    title: title.slice(0, 300),
    description: typeof r.description === 'string' ? r.description.slice(0, 2000) : '',
    metric: typeof r.metric === 'string' ? r.metric.slice(0, 120) : undefined,
    priority:
      r.priority === 1 || r.priority === 2 || r.priority === 3 ? (r.priority as 1 | 2 | 3) : undefined,
    sku: clampStr(r.sku, 120),
    productName: clampStr(r.productName, 300),
    tags: tags && tags.length ? tags : undefined,
    recommendation: parseRecommendation(r.recommendation),
  };
}

/** Собрать отчёт из корневого объекта { summary, insights[] }. */
function buildReport(o: Record<string, unknown>): ParsedAiReport | null {
  const summary = typeof o.summary === 'string' ? o.summary : '';
  const rawInsights = Array.isArray(o.insights) ? o.insights : [];
  const insights: Insight[] = [];
  for (const it of rawInsights) {
    if (!it || typeof it !== 'object') continue;
    const ins = parseInsight(it as Record<string, unknown>);
    if (ins) insights.push(ins);
  }
  if (!summary && insights.length === 0) return null;
  return { summary: summary.slice(0, 4000), insights: insights.slice(0, 40) };
}

/** Достать summary регуляркой — фолбэк, когда корневой объект оборвался. */
function matchSummary(text: string): string | undefined {
  const m = text.match(/"summary"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (!m) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

/**
 * Извлечь отчёт из ответа ИИ. Терпимо к: markdown-обёртке (```json),
 * преамбуле/эпилогу с посторонними скобками (модель иногда добавляет вступление
 * вопреки инструкции — частая причина «не удалось разобрать» на первом запуске)
 * и к усечённому JSON (модель не дописала ответ). Стратегии:
 *  1) полноценный корневой объект { summary, insights } среди top-level объектов;
 *  2) спасение — каждый сбалансированный объект с title как отдельный инсайт +
 *     summary регуляркой (когда корень оборвался на полуслове).
 * Возвращает null только если не нашлось ни summary, ни одного инсайта.
 */
export function parseAiInsightsReport(raw: string): ParsedAiReport | null {
  if (!raw || raw.length > 32000) return null;
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();

  const objects = [...topLevelObjects(text)];

  // 1) Полноценный отчёт.
  for (const o of objects) {
    if ('summary' in o || Array.isArray(o.insights)) {
      const rep = buildReport(o);
      if (rep) return rep;
    }
  }

  // 2) Спасение из усечённого/«грязного» ответа.
  const insights: Insight[] = [];
  for (const o of objects) {
    const ins = parseInsight(o);
    if (ins) insights.push(ins);
  }
  const summary = matchSummary(text) ?? '';
  if (!summary && insights.length === 0) return null;
  return { summary: summary.slice(0, 4000), insights: insights.slice(0, 40) };
}
