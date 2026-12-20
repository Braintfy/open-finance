// PURPOSE: Блок «Ozon · KPI» — 4-6 StatCard в горизонтальной сетке
// (Оплаты/Продано, шт./Расход/ДРР/AOV/CPO). Поддерживает delta vs прошлый период
// и мини-sparkline.

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { Activity, AlertTriangle, Check, RefreshCw } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { useLastFetched } from '@/lib/blocks/use-last-fetched';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { StatCard } from '@/components/blocks/stat-card';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import {
  PeriodPicker,
  resolveOzonPeriod,
  ozonPeriodToSearchParams,
  describePeriod,
  type PeriodPreset,
  type PeriodValue,
} from '@/components/blocks/period-picker';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { OzonSyncSection } from '@/components/unit-economics/ozon-sync-section';
import { DropdownSelect } from '@/components/unit-economics/dropdown-select';
import { useBlockValuePublisher, formatPeriodKey, serializeSpark } from '@/lib/blocks/values';
import { useBlockPeriod } from '@/lib/blocks/use-block-period';
import { useOzonSyncListener } from '@/lib/blocks/use-ozon-sync-listener';
import { Lock } from 'lucide-react';
import type {
  BlockDef,
  BlockRenderProps,
  BlockSettingsFormProps,
} from '../types';
import type { OzonKpiResponse } from '@/app/api/marketplaces/ozon/kpi/route';

const VisibleCardsSchema = z.object({
  revenue: z.boolean().default(true),
  orders: z.boolean().default(true),
  ads: z.boolean().default(true),
  drr: z.boolean().default(true),
  aov: z.boolean().default(false),
  cpo: z.boolean().default(false),
});

export const OzonKpiBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodPreset: z
    .enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom'])
    .default('7d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
  /** Режим сравнения для delta-бейджей. week-ago (default) = тот же период неделю назад, previous = предыдущий отрезок, month-ago = месяц назад. */
  compareMode: z.enum(['previous', 'week-ago', 'month-ago']).default('week-ago'),
  visibleCards: VisibleCardsSchema.default({}),
});

export type OzonKpiBlockConfig = z.infer<typeof OzonKpiBlockConfigSchema>;

function parseConfig(raw: unknown): OzonKpiBlockConfig {
  return OzonKpiBlockConfigSchema.parse(raw ?? {});
}

function deltaPercent(current: number, previous: number): number {
  if (previous === 0) return current === 0 ? 0 : 100;
  return ((current - previous) / previous) * 100;
}

function formatForTooltip(value: number, kind: 'rub' | 'int' | 'pct'): string {
  if (!Number.isFinite(value)) return '—';
  if (kind === 'rub') {
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency: 'RUB',
      maximumFractionDigits: 0,
    }).format(value);
  }
  if (kind === 'pct') {
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value) + '%';
  }
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(value);
}

function buildDeltaTooltip(
  metric: string,
  current: number,
  previous: number,
  baselineLabel: string,
  kind: 'rub' | 'int' | 'pct',
): string {
  const diff = current - previous;
  const sign = diff > 0 ? '+' : '';
  return (
    `${metric}: ${formatForTooltip(current, kind)} ` +
    `(vs ${baselineLabel.toLowerCase()}: ${formatForTooltip(previous, kind)}, ` +
    `разница ${sign}${formatForTooltip(diff, kind)})`
  );
}

type CompareMode = 'previous' | 'week-ago' | 'month-ago';

const COMPARE_OPTIONS: Array<{ value: CompareMode; label: string; description: string }> = [
  {
    value: 'week-ago',
    label: 'Неделя назад',
    description: 'Сравнение с той же датой неделю назад (день-к-дню, учитывает weekly seasonality).',
  },
  {
    value: 'month-ago',
    label: 'Месяц назад',
    description: 'Сравнение с тем же периодом месяц назад (учитывает месячную динамику).',
  },
  {
    value: 'previous',
    label: 'Прошлый период',
    description: 'Сравнение с предыдущим отрезком той же длины (напр. 7д ↔ предыдущие 7д).',
  },
];

function RenderOzonKpi({ instance, onConfigChange }: BlockRenderProps) {
  const config = useMemo(() => parseConfig(instance.config), [instance.config]);
  // v0.23: единый useBlockPeriod — блок по дефолту наследует global page period
  // (override от PagePeriodHeader); inline PeriodPicker создаёт override.
  const {
    period,
    setOverride: setPeriodOverride,
    resetToGlobal: resetPeriodToGlobal,
    isOverride: isPeriodOverride,
    ready: periodReady,
  } = useBlockPeriod({
    instanceId: instance.id,
    configOverride: {
      preset: config.periodPreset,
      customFrom: config.customFrom ?? null,
      customTo: config.customTo ?? null,
    },
    defaultMode: 'global',
    // Persist explicit period changes to DB config so /api/blocks/sources uses the correct period
    // in the cross-page source picker (avoids value mismatch between pages).
    onConfigChange: (next) => {
      if (next) {
        onConfigChange?.({
          ...config,
          periodPreset: next.preset,
          customFrom: next.customFrom,
          customTo: next.customTo,
        } as unknown as Record<string, unknown>);
      }
    },
  });
  const setPeriod = useCallback(
    (next: PeriodValue) =>
      setPeriodOverride({
        preset: next.preset,
        customFrom: next.customFrom ?? null,
        customTo: next.customTo ?? null,
      }),
    [setPeriodOverride],
  );
  const [compareMode, setCompareMode] = useState<CompareMode>(config.compareMode);
  // Синхронизируем локальный compareMode если config изменился извне (SettingsForm).
  useEffect(() => {
    setCompareMode(config.compareMode);
  }, [config.compareMode]);
  // Смена сравнения должна персиститься в config, иначе при ре-рендере/перезагрузке
  // откатывается на дефолт (баг «Сравнить с» сбрасывается). v0.32.
  const handleCompareModeChange = useCallback(
    (next: CompareMode) => {
      setCompareMode(next);
      onConfigChange?.({ ...config, compareMode: next } as unknown as Record<string, unknown>);
    },
    [config, onConfigChange],
  );
  const [data, setData] = useState<OzonKpiResponse | null>(null);
  const [loading, setLoading] = useState(false);
  useReportBlockLoading(loading);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const { markFetched, label: lastFetchedLabel, justUpdated } = useLastFetched();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchData = useCallback(async () => {
    if (!config.accountId) {
      setData(null);
      setError('Подключите Ozon-магазин в настройках блока.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const msc = resolveOzonPeriod(period.preset, period.customFrom, period.customTo);
      const params = ozonPeriodToSearchParams(msc, {
        accountId: config.accountId,
        compareMode,
      });
      const res = await fetch(`/api/marketplaces/ozon/kpi?${params}`);
      const json = await res.json();
      if (!mountedRef.current) return;
      if (res.ok && json.ok) {
        setData(json as OzonKpiResponse);
        markFetched();
      } else {
        setError(json.error ?? `HTTP ${res.status}`);
        setData(null);
      }
    } catch (e) {
      if (!mountedRef.current) return;
      setData(null);
      setError(e instanceof Error ? e.message : 'Failed');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [config.accountId, period.preset, period.customFrom, period.customTo, compareMode]);

  useEffect(() => {
    if (!periodReady) return;
    fetchData();
  }, [fetchData, periodReady]);

  useOzonSyncListener(fetchData);

  const hasSales = Boolean(data?.coverage.days);
  const hasAds = Boolean(data && data.adsSource !== 'none');
  const hasPreviousAds = Boolean(data && data.previousAdsSource !== 'none');
  const complete = data && data.coverage.days === data.coverage.requested && data.coverage.rejected === 0;
  const comparable = complete && data.previousCoverage.days === data.previousCoverage.requested &&
    data.previousCoverage.rejected === 0;
  const sparklineRevenue = useMemo(
    () => (data?.byDay ?? []).map((d) => d.revenueRub),
    [data],
  );
  const sparklineOrders = useMemo(
    () => (data?.byDay ?? []).map((d) => d.orders),
    [data],
  );
  const sparklineAds = useMemo(() => (data?.byDay ?? []).map((d) => d.adsRub), [data]);
  // ДРР без оплат не определён. Пропускаем весь мини-график при разрывах.
  const sparklineDrr = useMemo(() => {
    const days = data?.byDay ?? [];
    return days.some((d) => d.revenueRub <= 0) ? [] :
      days.map((d) => (d.adsRub / d.revenueRub) * 100);
  }, [data]);
  // Подписи к точкам спарклайна: «15 мая», «16 мая», …
  const sparklineDates = useMemo(
    () =>
      (data?.byDay ?? []).map((d) => {
        if (!d.date) return '';
        const dt = new Date(d.date + 'T00:00:00Z');
        return dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
      }),
    [data],
  );
  const hasSparklineDates = sparklineDates.length > 1;

  // Публикуем KPI как источники для cell-binding (модалка «Связать ячейку»).
  // Ключи и лейблы match'атся с /api/blocks/sources fieldsForBlock.
  // Previous-period поля и delta% — для цельной модалки связей и hero-блоков.
  const prevRevenue = data?.previous.revenueRub ?? 0;
  const prevOrders = data?.previous.orders ?? 0;
  const prevAds = data?.previous.adsRub ?? 0;
  const currRevenue = data?.current.revenueRub ?? 0;
  const currOrders = data?.current.orders ?? 0;
  const currAds = data?.current.adsRub ?? 0;
  const deltaRevenuePct =
    prevRevenue > 0 ? Math.round(((currRevenue - prevRevenue) / prevRevenue) * 1000) / 10 : 0;
  const deltaOrdersPct =
    prevOrders > 0 ? Math.round(((currOrders - prevOrders) / prevOrders) * 1000) / 10 : 0;
  const deltaAdsPct =
    prevAds > 0 ? Math.round(((currAds - prevAds) / prevAds) * 1000) / 10 : 0;

  // Богатый текстовый контекст для «AI Анализ раздела» (конвенция __aiContext).
  const aiContext = useMemo(() => {
    if (!data || !complete) return null;
    return `Оплаты покупателей до вычета возвратов ${currRevenue} ₽, продано ${currOrders} шт., ` +
      `средняя цена ${data.current.aovRub ?? '—'} ₽, реклама ${hasAds ? currAds : '—'} ₽, ` +
      `ДРР ${data.current.drrPct?.toFixed(1) ?? '—'}%.`;
  }, [data, complete, currRevenue, currOrders, currAds, hasAds]);

  useBlockValuePublisher(instance.id, {
    // Money fields published in KOPECKS (× 100) — global convention.
    // StatCard displays use rubles directly from data (not from this publisher).
    value: hasSales ? Math.round(currRevenue * 100) : null,
    revenue: hasSales ? Math.round(currRevenue * 100) : null,
    orders: hasSales ? currOrders : null,
    ads: hasAds ? Math.round(currAds * 100) : null,
    drr: data?.current.drrPct ?? null,
    aov: data?.current.aovRub != null ? Math.round(data.current.aovRub * 100) : null,
    cpo: data?.current.cpoRub != null ? Math.round(data.current.cpoRub * 100) : null,
    revenuePrev: data?.previousCoverage.days ? Math.round(prevRevenue * 100) : null,
    ordersPrev: data?.previousCoverage.days ? prevOrders : null,
    adsPrev: hasPreviousAds ? Math.round(prevAds * 100) : null,
    deltaRevenuePct: comparable && prevRevenue > 0 ? deltaRevenuePct : null,
    deltaOrdersPct: comparable && prevOrders > 0 ? deltaOrdersPct : null,
    deltaAdsPct: hasAds && hasPreviousAds && prevAds > 0 ? deltaAdsPct : null,
    __spark: complete ? serializeSpark(sparklineRevenue) : null,
    __labels:
      'value=Оплаты / период,revenue=Оплаты / период,orders=Продано шт. / период,' +
      'ads=Расход на рекламу,drr=ДРР %,aov=Средняя цена,cpo=Реклама на шт.,' +
      'revenuePrev=Оплаты / прошлый период,ordersPrev=Продано шт. / прошлый период,' +
      'adsPrev=Реклама / прошлый период,deltaRevenuePct=Δ Оплаты %,' +
      'deltaOrdersPct=Δ Продано шт. %,deltaAdsPct=Δ Реклама %',
    __money: 'value,revenue,ads,aov,cpo,revenuePrev,adsPrev',
    __periodKey: formatPeriodKey(period),
    __aiContext: aiContext,
  });

  return (
    <Card className="flex h-full flex-col overflow-auto p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <PeriodPicker
          value={{ preset: period.preset as PeriodPreset, customFrom: period.customFrom, customTo: period.customTo }}
          onChange={setPeriod}
          compact
          collapsed
        />
        {isPeriodOverride && (
          <button
            type="button"
            onClick={resetPeriodToGlobal}
            className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded bg-amber-50 px-1.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200 transition hover:bg-amber-100 dark:bg-amber-950 dark:text-amber-300 dark:ring-amber-900"
            title="Локальный период этого блока. Клик — вернуться к периоду страницы."
          >
            <Lock className="h-2.5 w-2.5" />
            свой
          </button>
        )}
        {data?.period && (
          <span
            className="text-[10px] text-muted-foreground"
            title="Период в Europe/Moscow — как в кабинете Ozon"
          >
            {describePeriod({
              from: new Date(data.period.fromDate + 'T00:00:00Z'),
              to: new Date(data.period.toDateExclusive + 'T00:00:00Z'),
            })}
          </span>
        )}
        <div
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
          title="Бейджи ↗/↘ справа от каждой метрики показывают изменение относительно этого baseline'а."
        >
          <span className="hidden sm:inline">Сравнить с:</span>
          <DropdownSelect
            value={compareMode}
            onChange={(v) => handleCompareModeChange(v as CompareMode)}
            options={COMPARE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            triggerClassName="h-6 min-w-[8rem] max-w-[11rem]"
          />
        </div>
        {data && (!complete || !comparable) && (
          <span className="text-[10px] text-amber-700 dark:text-amber-300"
            title="Если начисления загружены не полностью, сравнение скрыто. Запустите синхронизацию.">
            {!complete ? `Дней с начислениями ${data.coverage.days}/${data.coverage.requested}` : 'Неполный период сравнения'}
            {data.coverage.rejected > 0 && ` · пропущено строк ${data.coverage.rejected}`}
          </span>
        )}
        {/* Badge источника рекламных данных. Помогает быстро понять,
            почему «Расход» отличается от кабинета Ozon. v0.32: бейдж
            «Эталон Ads» убран (источник «Расхода» — в тултипе карточки). */}
        {data?.adsSource === 'performance' && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:bg-sky-950 dark:text-sky-300"
            title="Расход рассчитан из CPC (perf_sku_stats) + CPO (perf_cpo_daily). Запустите sync «Эталон расхода рекламы» (perfExpenseDaily) для точных цифр из Ozon Performance API."
          >
            CPC+CPO
          </span>
        )}
        {data?.adsSource === 'transactions-heuristic' && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-950 dark:text-amber-300"
            title="Performance API не подключён — расход взят по эвристике из транзакций"
          >
            <AlertTriangle className="h-2.5 w-2.5" />
            Реклама ≈
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {lastFetchedLabel && (
            <span
              className={
                'flex items-center gap-1 text-[10px] transition-colors ' +
                (justUpdated ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground')
              }
              title={`Последнее обновление: ${lastFetchedLabel}`}
            >
              {justUpdated && <Check className="h-2.5 w-2.5" />}
              {lastFetchedLabel}
            </span>
          )}
          <button
            type="button"
            onClick={() => fetchData()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
            title="Обновить данные"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>
      {error ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-[12px] text-muted-foreground">
          {error}
          <button
            type="button"
            onClick={() => fetchData()}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-[11px] font-medium text-foreground hover:bg-accent"
          >
            <RefreshCw className="h-3 w-3" /> Обновить
          </button>
        </div>
      ) : (
        <div className="grid flex-1 grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-4">
          {config.visibleCards.revenue && (
            <StatCard
              label="Оплаты"
              value={hasSales ? currRevenue : '—'}
              hint={hasSales ? 'До вычета возвратов' : 'Нет начислений'}
              format="rub"
              delta={
                data && comparable && data.previous.revenueRub > 0 ? {
                  value: deltaPercent(data.current.revenueRub, data.previous.revenueRub),
                  label: `vs ${data.compareLabel}`,
                  tooltip: buildDeltaTooltip(
                    'Оплаты',
                    data.current.revenueRub,
                    data.previous.revenueRub,
                    data.compareLabel,
                    'rub',
                  ),
                  goodDirection: 'up',
                } : null
              }
              sparkline={complete && sparklineRevenue.length > 1 ? sparklineRevenue : null}
              sparklineLabels={hasSparklineDates ? sparklineDates : null}
              accent="emerald"
              loading={loading && !data}
            />
          )}
          {config.visibleCards.orders && (
            <StatCard
              label="Продано, шт."
              value={hasSales ? currOrders : '—'}
              format="int"
              delta={
                data && comparable && data.previous.orders > 0 ? {
                  value: deltaPercent(data.current.orders, data.previous.orders),
                  label: `vs ${data.compareLabel}`,
                  tooltip: buildDeltaTooltip(
                    'Продано, шт.',
                    data.current.orders,
                    data.previous.orders,
                    data.compareLabel,
                    'int',
                  ),
                  goodDirection: 'up',
                } : null
              }
              sparkline={complete && sparklineOrders.length > 1 ? sparklineOrders : null}
              sparklineLabels={hasSparklineDates ? sparklineDates : null}
              accent="sky"
              loading={loading && !data}
            />
          )}
          {config.visibleCards.ads && (
            <StatCard
              label="Расход на рекламу"
              value={hasAds ? currAds : '—'}
              format="rub"
              delta={
                data && hasAds && hasPreviousAds && data.previous.adsRub > 0 ? {
                  value: deltaPercent(data.current.adsRub, data.previous.adsRub),
                  label: `vs ${data.compareLabel}`,
                  tooltip: buildDeltaTooltip(
                    'Расход на рекламу',
                    data.current.adsRub,
                    data.previous.adsRub,
                    data.compareLabel,
                    'rub',
                  ),
                  goodDirection: 'down',
                } : null
              }
              sparkline={complete && hasAds && sparklineAds.length > 1 ? sparklineAds : null}
              sparklineLabels={hasSparklineDates ? sparklineDates : null}
              hint={
                !hasAds ? 'Нет данных о рекламе' : data?.current.cpoRub != null
                  ? `${Math.round(data.current.cpoRub)} ₽ на проданную единицу` : undefined
              }
              accent="rose"
              loading={loading && !data}
            />
          )}
          {config.visibleCards.drr && (
            <StatCard
              label="ДРР"
              value={data?.current.drrPct ?? '—'}
              format="pct"
              tone={
                data?.current.drrPct !== null &&
                data?.current.drrPct !== undefined &&
                data.current.drrPct > 20
                  ? 'warning'
                  : 'default'
              }
              delta={
                data && data.current.drrPct !== null && data.previous.drrPct !== null
                  ? {
                      value: data.current.drrPct - data.previous.drrPct,
                      suffix: 'п.п.',
                      label: `vs ${data.compareLabel}`,
                      tooltip: buildDeltaTooltip(
                        'ДРР',
                        data.current.drrPct,
                        data.previous.drrPct,
                        data.compareLabel,
                        'pct',
                      ),
                      goodDirection: 'down',
                    }
                  : null
              }
              hint="Цель: ≤ 20%"
              sparkline={complete && hasAds && sparklineDrr.length > 1 ? sparklineDrr : null}
              sparklineLabels={hasSparklineDates ? sparklineDates : null}
              accent="amber"
              loading={loading && !data}
            />
          )}
          {config.visibleCards.aov && (
            <StatCard
              label="Средняя цена"
              value={data?.current.aovRub ?? '—'}
              format="rub"
              delta={
                data && comparable && data.current.aovRub !== null && data.previous.aovRub !== null && data.previous.aovRub > 0
                  ? {
                      value: deltaPercent(data.current.aovRub, data.previous.aovRub),
                      label: `vs ${data.compareLabel}`,
                      tooltip: buildDeltaTooltip(
                        'Средняя цена',
                        data.current.aovRub,
                        data.previous.aovRub,
                        data.compareLabel,
                        'rub',
                      ),
                      goodDirection: 'up',
                    }
                  : null
              }
              accent="violet"
              loading={loading && !data}
            />
          )}
          {config.visibleCards.cpo && (
            <StatCard
              label="Реклама на шт."
              value={data?.current.cpoRub ?? '—'}
              format="rub"
              delta={
                data && comparable && data.current.cpoRub !== null && data.previous.cpoRub !== null && data.previous.cpoRub > 0
                  ? {
                      value: deltaPercent(data.current.cpoRub, data.previous.cpoRub),
                      label: `vs ${data.compareLabel}`,
                      tooltip: buildDeltaTooltip(
                        'Реклама на шт.',
                        data.current.cpoRub,
                        data.previous.cpoRub,
                        data.compareLabel,
                        'rub',
                      ),
                      goodDirection: 'down',
                    }
                  : null
              }
              accent="rose"
              loading={loading && !data}
            />
          )}
        </div>
      )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = parseConfig(config);
  function patch(updates: Partial<OzonKpiBlockConfig>) {
    const next = { ...parsed, ...updates };
    onChange(next as unknown as Record<string, unknown>);
  }
  return (
    <div className="space-y-4">
      <OzonAccountSelector
        value={parsed.accountId}
        onChange={(id) => patch({ accountId: id })}
        showPerfStatus
      />
      <div className="space-y-1.5">
        <Label className="text-[11px] text-muted-foreground">Дефолтный период</Label>
        <PeriodPicker
          value={{
            preset: parsed.periodPreset as PeriodPreset,
            customFrom: parsed.customFrom,
            customTo: parsed.customTo,
          }}
          onChange={(v) =>
            patch({
              periodPreset: v.preset,
              customFrom: v.customFrom ?? null,
              customTo: v.customTo ?? null,
            })
          }
        />
      </div>
      <div className="space-y-1.5">
        <Label className="text-[11px] text-muted-foreground">Сравнение по умолчанию</Label>
        <DropdownSelect
          value={parsed.compareMode}
          onChange={(v) => patch({ compareMode: v as CompareMode })}
          options={COMPARE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
          triggerClassName="h-8 w-full max-w-full"
        />
        <p className="text-[10px] text-muted-foreground/80">
          {COMPARE_OPTIONS.find((o) => o.value === parsed.compareMode)?.description}
        </p>
      </div>
      <div className="space-y-2">
        <Label className="text-[11px] text-muted-foreground">Видимые карточки</Label>
        <div className="space-y-2">
          <div className="space-y-1">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground/70">
              Основные
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {(
                [
                  ['revenue', 'Оплаты'],
                  ['orders', 'Продано, шт.'],
                  ['ads', 'Расход'],
                  ['drr', 'ДРР'],
                ] as const
              ).map(([key, label]) => (
                <label
                  key={key}
                  className="flex items-center justify-between rounded-md border border-border/60 px-2 py-1.5 text-[12px]"
                >
                  <span>{label}</span>
                  <Switch
                    checked={parsed.visibleCards[key]}
                    onCheckedChange={(on) =>
                      patch({
                        visibleCards: { ...parsed.visibleCards, [key]: on },
                      })
                    }
                  />
                </label>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground/70">
              Дополнительные
            </div>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ['aov', 'Средняя цена'],
                  ['cpo', 'Реклама на шт.'],
                ] as const
              ).map(([key, label]) => (
                <label
                  key={key}
                  className="flex items-center justify-between rounded-md border border-dashed border-border/60 px-2 py-1.5 text-[12px]"
                >
                  <span>{label}</span>
                  <Switch
                    checked={parsed.visibleCards[key]}
                    onCheckedChange={(on) =>
                      patch({
                        visibleCards: { ...parsed.visibleCards, [key]: on },
                      })
                    }
                  />
                </label>
              ))}
            </div>
          </div>
        </div>
      </div>
      <OzonSyncSection
        accountId={parsed.accountId}
        showPreflightWarning={false}
        title="Синхронизация данных"
      />
    </div>
  );
}

export const UnitOzonKpiBlock: BlockDef = {
  type: 'unit.ozon-kpi',
  displayName: 'Ozon · KPI',
  description:
    'Оплаты и продажи по дате начисления, средняя цена за единицу, реклама и ДРР.',
  category: 'stats',
  icon: Activity,
  defaultSize: { w: 12, h: 4 },
  minSize: { w: 4, h: 3 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonKpiBlockConfigSchema,
  defaultConfig: () => OzonKpiBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonKpi,
};
