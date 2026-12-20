// PURPOSE: Shared controls and date-scoped requests for the Ozon sales overview and trend chart.
'use client';

import { useCallback, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, Undo2 } from 'lucide-react';
import { PeriodPicker } from '@/components/blocks/period-picker';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import { ozonPeriodOverride, ozonPeriodPatch, type PeriodMode } from '@/lib/blocks/analytics-period';
import { useEffectivePeriod } from '@/lib/blocks/page-period-context';
import { useBlockPeriod } from '@/lib/blocks/use-block-period';
import { useOzonSyncListener } from '@/lib/blocks/use-ozon-sync-listener';
import {
  describeOzonQueryPeriod, ozonPeriodToSearchParams, resolveOzonQueryPeriod,
  validSalesRequest, type OzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';
import type { OzonRangeTotals } from '@/lib/marketplaces/ozon/analytics-range';
import type { BlockRenderProps } from '../types';

type OverviewConfig = { accountId: string | null; periodMode?: PeriodMode };
type OverviewData = { ok: true; period: OzonQueryPeriod; coverage: OzonRangeTotals['coverage'] };
export function useOverview<T extends OverviewData>(
  props: BlockRenderProps, config: OverviewConfig, route: 'kpi' | 'timeseries', options: Record<string, string>,
) {
  const { instance, onConfigChange, tenantId } = props;
  const local = useBlockPeriod({
    instanceId: instance.id,
    configOverride: ozonPeriodOverride(config, route === 'kpi' ? '7d' : '30d'),
    configMode: config.periodMode,
    onConfigChange: (next) => onConfigChange?.({ ...config, ...ozonPeriodPatch(next) }),
  });
  const { period } = local;
  const range = resolveOzonQueryPeriod(period.preset, period.customFrom, period.customTo);
  const valid = validSalesRequest(range, config.accountId);
  const url = '/api/marketplaces/ozon/' + route + '?' + ozonPeriodToSearchParams(range, {
    ...options, ...(config.accountId ? { accountId: config.accountId } : {}),
  });
  const enabled = local.ready && valid;
  const { data, isFetching, isError, refetch, dataUpdatedAt } = useQuery({
    enabled, queryKey: ['ozon-overview', tenantId, url], retry: false,
    gcTime: 60_000, staleTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(url, { signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Не удалось загрузить отчёт');
      const report: T = await response.json();
      if (!report.ok || report.period.fromDate !== range.fromDate || report.period.toDateExclusive !== range.toDateExclusive ||
          report.period.timezone !== range.timezone) throw new Error('Период данных изменился');
      return report;
    },
  });
  const refresh = useCallback(() => { if (enabled) void refetch(); }, [enabled, refetch]);
  useOzonSyncListener(refresh);
  useReportBlockLoading(isFetching);
  return {
    data: enabled && !isError ? data ?? null : null,
    message: !valid ? 'Проверьте магазин и период. Можно выбрать до 400 дней.' :
      isError ? 'Не удалось загрузить данные Ozon. Попробуйте обновить блок.' : 'Загружаем данные…',
    refresh, isFetching, local, range, dataUpdatedAt,
  };
}

export function OverviewPeriod({ state, children }: {
  state: ReturnType<typeof useOverview>; children: ReactNode;
}) {
  const { local, range, refresh, dataUpdatedAt, isFetching } = state;
  const fetched = dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleTimeString('ru-RU') : null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
      <PeriodPicker compact collapsed maxDays={400} value={local.period} onChange={(next) => local.setOverride({
        preset: next.preset, customFrom: next.customFrom ?? null, customTo: next.customTo ?? null,
      })} />
      {local.isOverride && (
        <button type="button" onClick={local.resetToGlobal}
          className="inline-flex min-h-8 items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 text-[11px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
          title="У блока свой период. Вернуть общий период страницы">
          <Undo2 className="size-3" aria-hidden /> К периоду страницы
        </button>
      )}
      {children}
      <button type="button" aria-label="Обновить данные блока" disabled={isFetching}
        title={'Обновить данные · ' + describeOzonQueryPeriod(range) + (fetched ? ' · Загружено в ' + fetched : '')}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-60"
        onClick={refresh}>
        <RefreshCw className={'size-3.5 ' + (isFetching ? 'animate-spin' : '')} />
      </button>
    </div>
  );
}

export function PeriodSettings({ config, preset, patch }: {
  config: OverviewConfig; preset: '7d' | '30d'; patch: (next: ReturnType<typeof ozonPeriodPatch>) => void;
}) {
  const local = ozonPeriodOverride(config, preset);
  const { value } = useEffectivePeriod('overview-settings', local);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">{local ? 'Свой период' : 'Период страницы'}</span>
      <PeriodPicker compact collapsed maxDays={400} value={value} onChange={(v) => patch(ozonPeriodPatch(v))} />
      {local && <button type="button" className="text-primary hover:underline"
        onClick={() => patch(ozonPeriodPatch(null))}>К периоду страницы</button>}
    </div>
  );
}

export function OverviewNote({ coverage: c }: { coverage: OzonRangeTotals['coverage'] }) {
  if (c.comparable) return c.currentDay
    ? <span>Сегодняшние данные ещё обновляются.</span> : null;
  const items = [
    !c.salesComplete && `Дней с начислениями ${c.days}/${c.requested}`,
    !!c.rejected && `Пропущено строк · ${c.rejected}`,
    !c.adsComplete && `Дней с отчётом по рекламе ${c.adsDays}/${c.requested}`,
  ];
  return (
    <span className="font-medium text-amber-800 dark:text-amber-300">
      {items.filter(Boolean).join(' · ') || 'Данные несопоставимы'}. {c.currentDay ? 'За сегодня данные ещё поступают.' : 'Проверьте синхронизацию.'}
    </span>
  );
}

export { formatAnalyticsPercent as fmtPercent } from '@/lib/marketplaces/ozon/analytics-values';
export const fmtMoney = (n: number | null) => n == null ? '—' : n.toLocaleString('ru-RU', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
}) + ' ₽';
export const fmtQty = (n: number | null) => n == null ? '—' : n.toLocaleString('ru-RU');
