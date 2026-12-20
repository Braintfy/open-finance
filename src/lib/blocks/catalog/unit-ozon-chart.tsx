// PURPOSE: Ozon trends with one shared scale, explicit date gaps and signed buyer payments.
'use client';

import { useState } from 'react';
import { z } from 'zod';
import { ChartLine, SlidersHorizontal, Table2 } from 'lucide-react';
import { ChartShell, type ChartSeries } from '@/components/blocks/chart-shell';
import { useBlockSize } from '@/components/blocks/block-size';
import { Card } from '@/components/ui/card';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { DropdownSelect } from '@/components/unit-economics/dropdown-select';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { OzonSyncSection } from '@/components/unit-economics/ozon-sync-section';
import { formatPeriodKey, serializeSpark, useBlockValuePublisher } from '@/lib/blocks/values';
import { overviewValues } from '@/lib/marketplaces/ozon/analytics-values';
import type { OzonTimeseriesResponse } from '@/app/api/marketplaces/ozon/timeseries/route';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';
import {
  fmtMoney, fmtPercent, fmtQty, OverviewNote, OverviewPeriod, PeriodSettings, useOverview,
} from './unit-ozon-overview';

const VisibleSeriesSchema = z.object({
  revenueRub: z.boolean().default(true),
  afterRefundsRub: z.boolean().default(true),
  refundsRub: z.boolean().default(true),
  orders: z.boolean().default(true),
  adsRub: z.boolean().default(true),
  drrPct: z.boolean().default(true),
  aovRub: z.boolean().default(true),
});

export const OzonChartBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodMode: z.enum(['global', 'override']).optional(),
  periodPreset: z.enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom']).default('30d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
  granularity: z.enum(['day', 'week', 'month']).default('day'),
  visibleSeries: VisibleSeriesSchema.default({}),
  axisVisible: VisibleSeriesSchema.default({}),
  chartType: z.enum(['line', 'area', 'bar']).default('area'),
});
export type OzonChartBlockConfig = z.infer<typeof OzonChartBlockConfigSchema>;
type Key = keyof OzonChartBlockConfig['visibleSeries'];
type Point = OzonTimeseriesResponse['points'][number];
type Patch = (updates: Partial<OzonChartBlockConfig>) => void;

const definitions = {
  revenueRub: { label: 'Оплаты', color: '#059669', format: fmtMoney },
  afterRefundsRub: { label: 'После возвратов', color: '#0d9488', format: fmtMoney },
  refundsRub: { label: 'Возвраты', color: '#d97706', format: fmtMoney },
  orders: { label: 'Продано, шт.', color: '#0284c7', format: fmtQty },
  adsRub: { label: 'Реклама', color: '#e05265', format: fmtMoney },
  drrPct: { label: 'ДРР', color: '#c27c0e', format: fmtPercent },
  aovRub: { label: 'Средняя цена', color: '#8b5cf6', format: fmtMoney },
};
const keys = Object.keys(definitions) as Key[];
const intervals = [
  { value: 'day', label: 'По дням' }, { value: 'week', label: 'По неделям' }, { value: 'month', label: 'По месяцам' },
];
const types = [
  { value: 'area', label: 'Область' }, { value: 'line', label: 'Линия' }, { value: 'bar', label: 'Столбцы' },
];

function SeriesSettings({ config, patch }: { config: OzonChartBlockConfig; patch: Patch }) {
  const active = Object.values(config.visibleSeries).filter(Boolean).length;
  return (
    <div className="space-y-2.5 text-xs">
      <DropdownSelect value={config.chartType} options={types} triggerClassName="h-8 w-full"
        onChange={(v) => patch({ chartType: v as OzonChartBlockConfig['chartType'] })} />
      <div className="grid grid-cols-[1fr_3rem_3rem] gap-2 py-1 text-muted-foreground">
        <span>Показатель</span><span>Шкала</span><span>Видно</span>
      </div>
      {keys.map((key) => (
        <div key={key} className="grid grid-cols-[1fr_3rem_3rem] items-center gap-2">
          <span>{definitions[key].label}</span>
          <Switch aria-label={'Шкала · ' + definitions[key].label} checked={config.axisVisible[key]} disabled={!config.visibleSeries[key]}
            onCheckedChange={(on) => patch({ axisVisible: { ...config.axisVisible, [key]: on } })} />
          <Switch aria-label={'Показать · ' + definitions[key].label} checked={config.visibleSeries[key]}
            disabled={active === 1 && config.visibleSeries[key]}
            onCheckedChange={(on) => patch({ visibleSeries: { ...config.visibleSeries, [key]: on } })} />
        </div>
      ))}
    </div>
  );
}

function DateTable({ points, visible }: { points: Point[]; visible: Key[] }) {
  return (
    <div className="min-h-36 flex-1 overflow-auto rounded-lg border">
      <table className="w-full whitespace-nowrap text-right text-xs tabular-nums">
        <thead className="sticky top-0 z-10 bg-muted">
          <tr>
            <th className="sticky left-0 bg-muted px-3 py-2 text-left font-medium">Период</th>
            {visible.map((key) => <th key={key} className="px-3 py-2 font-medium">{definitions[key].label}</th>)}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.date} className="border-t hover:bg-muted/40">
              <th className="sticky left-0 bg-card px-3 py-2 text-left font-medium">{periodLabel(p)}</th>
              {visible.map((key) => <td key={key} className="px-3 py-2">{definitions[key].format(p[key])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function day(date: string) {
  return date.slice(8) + '.' + date.slice(5, 7);
}

function periodLabel(p: Point) {
  const from = day(p.date) + '.' + p.date.slice(0, 4);
  return p.date === p.lastDate ? from : from + ' – ' + day(p.lastDate) + '.' + p.lastDate.slice(0, 4);
}

function TrendChart({ points, selected, config, expense, narrow }: {
  points: Point[]; selected: Key; config: OzonChartBlockConfig; expense: boolean; narrow: boolean;
}) {
  const def = definitions[selected];
  const sales = points.flatMap((p) => p[selected] == null ? [] : [p[selected]]);
  if (!sales.length) return (
    <div className="m-auto px-4 py-5 text-center text-xs text-muted-foreground">
      {selected === 'drrPct' ? 'Для ДРР нужны оплаты и реклама за одни и те же дни.' :
        'За этот период нет полных значений. Попробуйте разбивку по дням или другой период.'}
    </div>
  );
  const isMoney = selected !== 'orders' && selected !== 'drrPct';
  const unit = isMoney ? ' ₽' : selected === 'orders' ? '' : ' %';
  const type = sales.length < 2 || sales.length < points.length ? 'bar' : config.chartType;
  const series: ChartSeries[] = [{
    key: selected, label: def.label + unit, color: def.color, type, barSize: type === 'bar' ? 20 : undefined,
  }];
  if (expense && points.some((p) => p.adsRub !== null)) series.push({
    key: 'adsRub', label: 'Реклама ₽', color: definitions.adsRub.color,
    type: type === 'bar' || points.some((p) => p.adsRub === null) ? 'bar' : 'line', barSize: 12,
  });
  const axis = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 });
  const negative = Math.min(...sales) < 0 || (expense && points.some((p) => (p.adsRub ?? 0) < 0));
  const year = points[0].date.slice(0, 4) !== points.at(-1)?.date.slice(0, 4);
  const data = points.map((p) => ({ ...p, label: day(p.date) + (year ? '.' + p.date.slice(2, 4) : '') }));
  return (
    <div className="min-h-[150px] flex-1" role="group" aria-label={'Динамика · ' + def.label}>
      <ChartShell data={data} series={series} xKey="label" height="fill" variant="rich"
        margin={{ top: 6, left: 0, right: narrow ? 12 : 20, bottom: 0 }}
        yAxes={[{ id: 'left', color: def.color, hide: !config.axisVisible[selected], width: narrow ? 48 : 64,
          domain: [negative ? 'auto' : 0, 'auto'], formatter: (n) => axis.format(n) + (selected === 'drrPct' ? '%' : '') }]}
        formatTooltipLabel={(s) => {
          const row = data.find((p) => p.label === s);
          return row ? periodLabel(row) : String(s);
        }}
        formatTooltipValue={(value) => value == null ? '—' : def.format(Number(value))} />
    </div>
  );
}

function RenderOzonChart(props: BlockRenderProps) {
  const { instance, onConfigChange } = props;
  const config = OzonChartBlockConfigSchema.parse(instance.config ?? {});
  const patch: Patch = (next) => onConfigChange?.({ ...config, ...next });
  const { width } = useBlockSize();
  const narrow = width < 610;
  const [selected, select] = useState<Key>('revenueRub');
  const [expense, compare] = useState(true);
  const [table, setTable] = useState(false);
  const state = useOverview<OzonTimeseriesResponse>(props, config, 'timeseries', { granularity: config.granularity });
  const { data } = state;
  const visible = keys.filter((key) => config.visibleSeries[key]);
  const focus = visible.includes(selected) ? selected : visible[0] ?? 'revenueRub';
  const overlay = (focus === 'revenueRub' || focus === 'afterRefundsRub') && visible.includes('adsRub');
  useBlockValuePublisher(instance.id, {
    ...overviewValues(data ? { kpi: data.totals, coverage: data.coverage } : null),
    label: instance.appearance?.title ?? 'Ozon · Динамика',
    __spark: data?.coverage.salesComplete ? serializeSpark(data.points.map((p) => p.revenueRub!)) : null,
    __periodKey: formatPeriodKey(state.local.period),
  });
  return (
    <Card className="flex h-full min-w-0 flex-col gap-2 overflow-auto p-3">
      <OverviewPeriod state={state}>
        <DropdownSelect options={intervals} value={config.granularity} triggerClassName="h-8 min-w-[7.2rem] rounded-md"
          onChange={(v) => patch({ granularity: v as OzonChartBlockConfig['granularity'] })} />
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className="inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium hover:bg-muted">
              <SlidersHorizontal className="size-3.5" aria-hidden /> Метрики
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="max-h-[70vh] w-[min(18rem,90vw)] overflow-auto">
            <SeriesSettings config={config} patch={patch} />
          </PopoverContent>
        </Popover>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-[11px]">
          {overlay && !table && (
            <label className="flex items-center gap-1.5">
              <Switch checked={expense} onCheckedChange={compare} /> С рекламой
            </label>
          )}
          <button type="button" className="inline-flex h-8 items-center gap-1 rounded-md border px-2 hover:bg-muted"
            onClick={() => setTable(!table)}>
            {table ? <ChartLine className="size-3.5" /> : <Table2 className="size-3.5" />}
            {table ? 'График' : 'Таблица'}
          </button>
        </div>
      </OverviewPeriod>
      {!data ? <div className="m-auto text-center text-xs text-muted-foreground" role="status">{state.message}</div>
        : !visible.length ? <div className="m-auto text-xs">Выберите хотя бы одну метрику.</div>
        : (
          <>
            {!table && (
              <div role="group" aria-label="Показатель на графике" className="grid gap-1"
                style={{ gridTemplateColumns: `repeat(${Math.min(narrow ? 2 : width < 945 ? 4 : 7, visible.length)}, minmax(0,1fr))` }}>
                {visible.map((key) => {
                  const def = definitions[key];
                  const unavailable = key === 'adsRub' ? data.adsSource === 'none' : !data.coverage.days;
                  const amount = unavailable ? null : data.totals[key];
                  return (
                    <button type="button" key={key} onClick={() => select(key)} aria-pressed={focus === key}
                      className={'flex min-w-0 flex-col items-start rounded-md border px-2 py-1 text-left ' +
                        (focus === key ? 'border-primary/50 bg-primary/5' : 'border-transparent bg-muted/50 hover:bg-muted')}>
                      <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                        <span className="size-1.5 shrink-0 rounded-full" style={{ background: def.color }} />
                        {def.label}
                      </span>
                      <span className="text-xs font-semibold tabular-nums">{def.format(amount)}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {table ? <DateTable points={data.points} visible={visible} />
              : <TrendChart points={data.points} config={config} selected={focus} expense={overlay && expense} narrow={narrow} />}
            <div className="flex flex-wrap justify-between gap-x-2 text-[11px] text-muted-foreground">
              <span>Оплаты по дате начисления · {config.granularity === 'week' ? 'неделя с понедельника · ' : ''}МСК</span>
              <OverviewNote coverage={data.coverage} />
            </div>
          </>
        )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = OzonChartBlockConfigSchema.parse(config ?? {});
  const patch: Patch = (updates) => onChange({ ...parsed, ...updates });
  return (
    <div className="space-y-4">
      <OzonAccountSelector aggregate value={parsed.accountId} onChange={(accountId) => patch({ accountId })} showPerfStatus />
      <PeriodSettings config={parsed} preset="30d" patch={patch} />
      <DropdownSelect options={intervals} value={parsed.granularity} triggerClassName="h-8 w-full"
        onChange={(v) => patch({ granularity: v as OzonChartBlockConfig['granularity'] })} />
      <SeriesSettings config={parsed} patch={patch} />
      <OzonSyncSection accountId={parsed.accountId} title="Синхронизация данных" />
    </div>
  );
}

export const UnitOzonChartBlock: BlockDef = {
  type: 'unit.ozon-chart',
  displayName: 'Ozon · Динамика',
  description: 'Оплаты, возвраты, продажи и реклама. График и таблица по дням, неделям и месяцам.',
  category: 'charts',
  icon: ChartLine,
  defaultSize: { w: 12, h: 7 },
  minSize: { w: 4, h: 4 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonChartBlockConfigSchema,
  defaultConfig: () => OzonChartBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonChart,
};
