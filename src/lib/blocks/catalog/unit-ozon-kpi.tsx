// PURPOSE: Ozon payments, returns, buyer prices and advertising from a single Moscow date range.
'use client';

import { z } from 'zod';
import { Activity } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { useBlockSize } from '@/components/blocks/block-size';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { OzonSettlementDialog } from '@/components/marketplaces/ozon-settlement-dialog';
import { OzonSyncSection } from '@/components/unit-economics/ozon-sync-section';
import { DropdownSelect } from '@/components/unit-economics/dropdown-select';
import { useBlockValuePublisher, formatPeriodKey, serializeSpark } from '@/lib/blocks/values';
import { addMonths, monthOf, mskDayOf } from '@/lib/metrics/period';
import { describeOzonQueryPeriod } from '@/lib/marketplaces/ozon/query-period';
import { overviewValues, changePct, changePoints } from '@/lib/marketplaces/ozon/analytics-values';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';
import type { OzonKpiResponse, CompareMode } from '@/app/api/marketplaces/ozon/kpi/route';
import {
  fmtMoney, fmtQty, fmtPercent, useOverview, OverviewPeriod, OverviewNote, PeriodSettings,
} from './unit-ozon-overview';

const VisibleCardsSchema = z.object({
  revenue: z.boolean().default(true),
  orders: z.boolean().default(true),
  ads: z.boolean().default(true),
  drr: z.boolean().default(true),
  aov: z.boolean().default(true),
  cpo: z.boolean().default(true),
});

export const OzonKpiBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodMode: z.enum(['global', 'override']).optional(),
  periodPreset: z.enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom']).default('7d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
  compareMode: z.enum(['previous', 'week-ago', 'month-ago']).default('previous'),
  visibleCards: VisibleCardsSchema.default({}),
});

export type OzonKpiBlockConfig = z.infer<typeof OzonKpiBlockConfigSchema>;

const COMPARE_OPTIONS = [
  { value: 'previous', label: 'Прошлый период', description: 'Предыдущий отрезок такой же длины.' },
  { value: 'week-ago', label: 'Неделю назад', description: 'Те же дни со сдвигом на неделю.' },
  { value: 'month-ago', label: 'Месяц назад', description: 'Те же даты в прошлом месяце. Полные месяцы сравниваются целиком.' },
];

type Metric = keyof OzonKpiResponse['current'];
const LABELS: Record<Metric, string> = {
  revenueRub: 'Оплатили покупатели',
  refundsRub: 'Возвраты',
  afterRefundsRub: 'После возвратов',
  orders: 'Продано, шт.',
  returnedUnits: 'Возвращено, шт.',
  aovRub: 'Средняя цена',
  adsRub: 'Реклама',
  drrPct: 'ДРР',
  cpoRub: 'Реклама на шт.',
};

function Trend({ values }: { values: (number | null)[] }) {
  const v = values.filter((n): n is number => n != null);
  if (v.length < 2 || v.length !== values.length) return null;
  const min = Math.min(...v);
  const range = Math.max(...v) - min;
  return (
    <svg width="70" height="17" viewBox="0 0 70 17" className="shrink-0 opacity-75" aria-hidden>
      <polyline fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"
        points={v.map((value, i) => `${i * 68 / (v.length - 1) + 1},${range ? 15 - 13 * (value - min) / range : 8}`).join(' ')} />
    </svg>
  );
}

function MetricTile({ data, metric, main, compact, spark }: {
  data: OzonKpiResponse; metric: Metric; main?: boolean; compact: boolean; spark: boolean;
}) {
  const sales = metric !== 'adsRub' && metric !== 'drrPct' && metric !== 'cpoRub';
  const available = (c: OzonKpiResponse['coverage']) => sales ? c.salesComplete
    : metric === 'adsRub' ? c.adsComplete : c.comparable;
  const present = sales ? data.coverage.days > 0 : data.adsSource !== 'none';
  const value = present ? data.current[metric] : null;
  const baseline = available(data.coverage) && available(data.previousCoverage) ? data.previous[metric] : null;
  const pct = metric === 'drrPct';
  const diff = pct ? changePoints(value, baseline) : changePct(value, baseline);
  const format = pct ? fmtPercent : metric === 'orders' || metric === 'returnedUnits' ? fmtQty : fmtMoney;
  const green = metric === 'afterRefundsRub';
  const previous = describeOzonQueryPeriod({ ...data.period, ...data.previousRange });
  const title = [LABELS[metric], format(value), baseline != null && `${previous} · ${format(baseline)}`].filter(Boolean).join(' · ');
  const hint = metric === 'refundsRub' && present ? fmtQty(data.current.returnedUnits) + ' шт.'
    : metric === 'drrPct' && !data.coverage.comparable ? 'Разные даты'
    : metric === 'adsRub' && !present ? 'Нет отчёта'
    : sales && !present ? 'Нет начислений' : null;
  const down = ['adsRub', 'drrPct', 'cpoRub', 'refundsRub'].includes(metric);
  const changeClass = !diff ? 'text-muted-foreground' : (diff > 0) !== down
    ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300';
  return (
    <div className={'flex min-w-0 flex-col justify-center rounded-lg px-2.5 py-1.5 ' +
      (green ? 'border border-emerald-200 bg-emerald-50/80 text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/55 dark:text-emerald-100'
        : main ? 'bg-muted/55' : 'border border-border/60')} title={title}>
      <div className={'flex flex-wrap items-center justify-between gap-x-1 text-[11px] font-medium ' +
        (green ? 'text-emerald-800 dark:text-emerald-300' : 'text-muted-foreground')}>
        <span>{LABELS[metric]}{hint && metric === 'refundsRub' ? ' · ' + hint : ''}</span>
        {spark && main && metric !== 'refundsRub' && <Trend values={data.byDay.map((p) => p[metric])} />}
      </div>
      <div className={'mt-0.5 break-words font-semibold leading-tight tracking-tight tabular-nums ' +
          (compact ? (main ? 'text-lg' : 'text-sm') : (main ? 'text-2xl' : 'text-lg'))}>
        {format(value)}
      </div>
      {diff !== null ? (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[10px] tabular-nums">
          <span className={'font-medium ' + changeClass}>{diff > 0 ? '+' : ''}{fmtQty(diff)}{pct ? ' п. п.' : ' %'}</span>
          {main && !compact && <span className="text-muted-foreground">было {format(baseline)}</span>}
        </div>
      ) : hint && metric !== 'refundsRub' ? <span className="text-[10px] text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

function RenderOzonKpi(props: BlockRenderProps) {
  const { instance, onConfigChange } = props;
  const config = OzonKpiBlockConfigSchema.parse(instance.config ?? {});
  const { width } = useBlockSize();
  const state = useOverview<OzonKpiResponse>(props, config, 'kpi', { compareMode: config.compareMode });
  const { data, local, range } = state;
  const current = data ? { kpi: data.current, coverage: data.coverage } : null;
  const previous = data ? { kpi: data.previous, coverage: data.previousCoverage } : null;
  const complete = data?.coverage.salesComplete;
  useBlockValuePublisher(instance.id, {
    ...overviewValues(current, previous),
    __spark: complete ? serializeSpark(data.byDay.map((d) => d.revenueRub!)) : null,
    __periodKey: formatPeriodKey(local.period),
    __aiContext: complete
      ? `${describeOzonQueryPeriod(data.period)}. Оплаты покупателей ${fmtMoney(data.current.revenueRub)}, продано ${data.current.orders} шт., после возвратов ${fmtMoney(data.current.afterRefundsRub)}. ` +
        (data.coverage.adsComplete ? `Реклама ${fmtMoney(data.current.adsRub)}, ДРР ${fmtPercent(data.current.drrPct)}.` : 'Рекламный отчёт за часть периода.')
      : null,
  });
  const month = monthOf(range.fromDate);
  const thisMonth = monthOf(mskDayOf(new Date()));
  const selectedMonth = month < thisMonth && range.fromDate === month && addMonths(month, 1) === range.toDateExclusive
    ? month : addMonths(thisMonth, -1);
  const show = config.visibleCards;
  const detail = ([
    ['orders', 'orders'], ['aov', 'aovRub'], ['ads', 'adsRub'], ['drr', 'drrPct'], ['cpo', 'cpoRub'],
  ] as const).filter(([key]) => show[key]);
  const compact = width < 890;
  const narrow = width < 600;
  return (
    <Card className="flex h-full min-w-0 flex-col gap-2 overflow-auto p-3">
      <OverviewPeriod state={state}>
        <div className="flex items-center gap-1.5" title="Сравнить показатели с другим периодом">
          {width >= 855 && <span className="text-[11px] text-muted-foreground">Сравнение</span>}
          <DropdownSelect value={config.compareMode} options={COMPARE_OPTIONS}
            onChange={(value) => onConfigChange?.({ ...config, compareMode: value as CompareMode })}
            triggerClassName="h-8 min-w-[8rem] max-w-[11rem] rounded-md" />
        </div>
        <div className="ml-auto"><OzonSettlementDialog accountId={config.accountId} month={selectedMonth.slice(0, 7)} /></div>
      </OverviewPeriod>
      {!data ? <div role="status" className="m-auto text-center text-xs text-muted-foreground">{state.message}</div> : (
        <>
          {show.revenue && (
            <div className={'grid flex-[1.2] gap-1.5 ' + (narrow ? 'grid-cols-1' : 'grid-cols-[1.15fr_0.9fr_1.15fr]')}>
              {(['revenueRub', 'refundsRub', 'afterRefundsRub'] as const).map((metric) => (
                <MetricTile key={metric} metric={metric} data={data} main compact={compact} spark={width >= 820} />
              ))}
            </div>
          )}
          {detail.length > 0 && (
            <div className="grid flex-1 gap-1.5" style={{ gridTemplateColumns:
              `repeat(${Math.min(narrow ? 2 : width < 780 ? 3 : 5, detail.length)},minmax(0,1fr))` }}>
              {detail.map(([, metric]) => (
                <MetricTile key={metric} metric={metric} data={data} compact={compact} spark={false} />
              ))}
            </div>
          )}
          {!detail.length && !show.revenue && <p className="m-auto text-xs text-muted-foreground">Включите показатели в настройках блока.</p>}
          <div className="flex flex-wrap items-center justify-between gap-x-2 text-[11px] leading-4 text-muted-foreground">
            <span>Оплаты по дате начисления. ДРР от оплат до возвратов.</span>
            <OverviewNote coverage={data.coverage} />
            {(data.coverage.salesComplete || data.coverage.adsComplete) && <span>
              Сравнение · {describeOzonQueryPeriod({ ...data.period, ...data.previousRange })}
              {data.previousRange.toDateExclusive > data.period.fromDate && ' · Даты пересекаются'}
              {!data.previousCoverage.salesComplete && ' · Есть пропуски в начислениях'}
              {data.coverage.adsComplete && !data.previousCoverage.adsComplete && ' · Реклама за часть периода'}
            </span>}
          </div>
        </>
      )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = OzonKpiBlockConfigSchema.parse(config ?? {});
  const patch = (updates: Partial<OzonKpiBlockConfig>) => onChange({ ...parsed, ...updates });
  return (
    <div className="space-y-4">
      <OzonAccountSelector aggregate value={parsed.accountId} onChange={(accountId) => patch({ accountId })} showPerfStatus />
      <PeriodSettings config={parsed} preset="7d" patch={patch} />
      <div className="space-y-1.5">
        <Label className="text-xs text-muted-foreground">Сравнение</Label>
        <DropdownSelect value={parsed.compareMode} onChange={(v) => patch({ compareMode: v as CompareMode })}
          options={COMPARE_OPTIONS} triggerClassName="h-8 w-full max-w-full" />
        <p className="text-[11px] text-muted-foreground">{COMPARE_OPTIONS.find((o) => o.value === parsed.compareMode)?.description}</p>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {([
          ['revenue', 'Оплаты и возвраты'], ['orders', 'Продано, шт.'], ['aov', 'Средняя цена'],
          ['ads', 'Реклама'], ['drr', 'ДРР'], ['cpo', 'Реклама на шт.'],
        ] as const).map(([key, label]) => (
          <label key={key} className="flex items-center justify-between gap-1 rounded-md border border-border/60 px-2 py-1.5 text-xs">
            {label}
            <Switch checked={parsed.visibleCards[key]}
              disabled={parsed.visibleCards[key] && Object.values(parsed.visibleCards).filter(Boolean).length === 1}
              onCheckedChange={(on) => patch({ visibleCards: { ...parsed.visibleCards, [key]: on } })} />
          </label>
        ))}
      </div>
      <OzonSyncSection accountId={parsed.accountId} title="Синхронизация данных" />
    </div>
  );
}

export const UnitOzonKpiBlock: BlockDef = {
  type: 'unit.ozon-kpi',
  displayName: 'Ozon · KPI',
  description: 'Оплаты, возвраты и реклама по датам начисления. Сверка удержаний и выплат за месяц.',
  category: 'stats',
  icon: Activity,
  defaultSize: { w: 12, h: 6 },
  minSize: { w: 4, h: 4 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonKpiBlockConfigSchema,
  defaultConfig: () => OzonKpiBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonKpi,
};
