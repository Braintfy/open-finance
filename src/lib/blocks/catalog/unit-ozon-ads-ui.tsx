// PURPOSE: Shared period, scoped request, publication and accessible table controls for Ozon ads.
'use client';

import { selectOzonShop } from '@/lib/marketplaces/ozon/shop-selection';

import { formatAnalyticsPercent } from '@/lib/marketplaces/ozon/analytics-values';
import { periodDays } from '@/lib/metrics/period';
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { ArrowDown, ArrowUp, ArrowUpDown, RefreshCw } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { PeriodPicker, type PeriodValue } from '@/components/blocks/period-picker';
import { SettingsSection, SettingsSliderRow } from '@/components/blocks/settings';
import { useBlockSize } from '@/components/blocks/block-size';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import { useEffectivePeriod } from '@/lib/blocks/page-period-context';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { useFormatRubles } from '@/lib/format-settings';
import { useMarketplaceAccounts } from '@/lib/marketplaces/use-accounts';
import { formatPeriodKey, useBlockValuePublisher } from '@/lib/blocks/values';
import { useBlockPeriod, type PeriodOverride } from '@/lib/blocks/use-block-period';
import { ozonPeriodOverride, ozonPeriodPatch } from '@/lib/blocks/analytics-period';
import { useOzonSyncListener } from '@/lib/blocks/use-ozon-sync-listener';
import {
  adFields, adValues, type AdKind, type AdReport, type AdSummary, type CampaignCoverage,
} from '@/lib/marketplaces/ozon/ads-analytics';
import {
  describeOzonQueryPeriod, ozonPeriodToSearchParams, resolveOzonQueryPeriod, validSalesRequest,
} from '@/lib/marketplaces/ozon/query-period';
import type { BlockRenderProps, BlockSettingsFormProps } from '../types';

export const AdConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodMode: z.enum(['global', 'override']).optional(),
  periodPreset: z.enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom']).default('30d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
});

type Config = z.infer<typeof AdConfigSchema> & { limit?: number };
const names = { campaigns: 'Кампании', 'top-ads': 'Товары в рекламе', 'search-phrases': 'Поисковые фразы' };

function override(v: PeriodValue): PeriodOverride {
  return { preset: v.preset, customFrom: v.customFrom ?? null, customTo: v.customTo ?? null };
}

export function AdSettings({ config, onChange, min }: {
  config: Config;
  onChange: BlockSettingsFormProps['onChange'];
  min?: number;
}) {
  const local = ozonPeriodOverride(config, '30d');
  const { value } = useEffectivePeriod('ad-settings', local ?? null);
  return (
    <>
      <OzonAccountSelector value={config.accountId} onChange={(accountId) => onChange({ ...config, accountId })} showPerfStatus />
      <SettingsSection label="Период" hint={local ? 'Свой период' : 'Период страницы'}>
        <div className="flex flex-wrap items-center gap-2">
          <PeriodPicker compact collapsed maxDays={400}
            value={value}
            onChange={(v) => onChange({ ...config, ...ozonPeriodPatch(override(v)) })} />
          {local && (
            <button type="button" className="text-xs text-primary hover:underline"
              onClick={() => onChange({ ...config, ...ozonPeriodPatch(null) })}>
              Вернуть период страницы
            </button>
          )}
        </div>
      </SettingsSection>
      {min !== undefined && config.limit !== undefined && (
        <SettingsSliderRow label="Лимит строк" min={min} max={500} value={config.limit}
          onChange={(limit) => onChange({ ...config, limit: Math.min(500, Math.max(min, Math.round(limit))) })} />
      )}
    </>
  );
}

const count = new Intl.NumberFormat('ru-RU');
export function useAdFormatting() {
  const rubles = useFormatRubles();
  return {
    money: (v: number | null) => v == null ? '—' : rubles(v),
    pct: formatAnalyticsPercent,
    qty: (v: number | null) => v == null ? '—' : count.format(v),
  };
}

function sourceLabel(kind: AdKind, summary: AdSummary | undefined) {
  if (kind === 'search-phrases') return 'Performance · фразы';
  if (kind === 'top-ads') return 'Performance · расходы по SKU';
  if (summary?.source === 'mixed') return 'Performance · кабинет и отчёты за недостающие дни';
  if (summary?.source === 'fallback') return 'Performance · отчёты по SKU и CPO';
  return 'Performance · рекламный кабинет';
}

function campaignCoverage(c: CampaignCoverage) {
  const dates = 'Дней с подтверждённым расходом кабинета ' + c.expenseDays + ' из ' + c.requested +
    ' · с отчётом по SKU ' + c.attributionDays + ' из ' + c.requested + '.';
  return c.mixedDays ? dates + ' Дней с пересечением сводки и детализации ' + c.mixedDays + '.' : dates;
}

function resolveRange(period: PeriodValue) {
  try {
    const range = resolveOzonQueryPeriod(period.preset, period.customFrom, period.customTo);
    return validSalesRequest(range, null) ? range : null;
  } catch {
    return null;
  }
}

export function useAdReport<K extends AdKind>(kind: K, props: BlockRenderProps, config: Config) {
  const { tenantId, instance, onConfigChange } = props;
  const savePeriod = useCallback((next: PeriodOverride | null) => {
    onConfigChange?.({ ...config, ...ozonPeriodPatch(next) });
  }, [config, onConfigChange]);
  const period = useBlockPeriod({
    instanceId: instance.id,
    configOverride: ozonPeriodOverride(config, '30d'),
    configMode: config.periodMode,
    onConfigChange: savePeriod,
  });
  const accounts = useMarketplaceAccounts({ marketplace: 'ozon' });
  const account = selectOzonShop(accounts.accounts, config.accountId);
  const range = resolveRange(period.period);
  const url = range && account?.perfConnected ? '/api/marketplaces/ozon/' + kind + '?' +
    ozonPeriodToSearchParams(range, {
      accountId: account.id, ...(config.limit ? { limit: String(config.limit) } : {}),
    }) : null;
  const enabled = period.ready && !!url && !accounts.error;
  const query = useQuery({
    queryKey: ['ozon-ad-report', tenantId, url],
    enabled, retry: false, gcTime: 60_000, staleTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!url) throw new Error('Нет магазина');
      const res = await fetch(url, { signal, cache: 'no-store' });
      if (!res.ok) throw new Error('Ошибка запроса');
      const report: AdReport<K> = await res.json();
      if (!report.ok || !range || report.period.fromDate !== range.fromDate ||
          report.period.toDateExclusive !== range.toDateExclusive || report.period.timezone !== range.timezone) {
        throw new Error('Период отчёта изменился');
      }
      return report;
    },
  });
  const { refetch } = query;
  const { error: accountsError, reload } = accounts;
  const refresh = useCallback(() => {
    if (enabled) void refetch();
    if (accountsError || !account?.perfConnected || account.perfStatus === 'error') void reload();
  }, [enabled, refetch, accountsError, reload, account?.perfConnected, account?.perfStatus]);
  useOzonSyncListener(refresh);
  const loading = !period.ready || accounts.loading || (enabled && query.isFetching);
  useReportBlockLoading(loading);
  const data = enabled && !loading && query.isSuccess ? query.data : null;
  const title = instance.appearance?.title || names[kind];
  const dates = range && period.ready ? describeOzonQueryPeriod(range).replace(/MSC|MSK/, 'МСК') : '';
  const source = sourceLabel(kind, data?.summary);
  const fields = adFields(kind);
  useBlockValuePublisher(instance.id, {
    ...adValues(kind, data?.summary ?? null, data?.period), label: title,
    __labels: fields.map((f) => f.name + '=' + f.label).join(','),
    __money: fields.filter((f) => f.format === 'money').map((f) => f.name).join(','),
    __periodKey: formatPeriodKey(period.period),
    __aiContext: data ? [
      title, account?.name, dates, source, data.summary.coverage ? campaignCoverage(data.summary.coverage)
        : 'Дней с данными ' + data.summary.days + ' из ' + periodDays(data.period),
      'Пропуски не означают ноль. Продажи по рекламе и оплаты покупателей могут различаться.',
      kind === 'campaigns' ? 'ДРР и продажи рассчитаны только по отчёту SKU.' : '',
      kind === 'search-phrases' && !data.rows.length ? 'Для поиска Ozon передаёт только показы и клики.' : '',
    ].filter(Boolean).join(' · ') : null,
  });
  const message = loading ? 'Загружаем данные…'
    : accounts.error ? 'Не удалось загрузить магазины. Повторите запрос.'
    : !account ? (accounts.accounts.length ? 'Выберите магазин в настройках блока.' : 'Подключите магазин Ozon.')
    : !account.perfConnected ? 'Подключите Ozon Performance для этого магазина.'
    : !range ? 'Проверьте даты. Можно выбрать до 400 дней.'
    : query.isError ? 'Не удалось загрузить отчёт. Повторите запрос.'
    : data?.rows.length ? null
    : kind === 'search-phrases' ? 'Поисковых запросов за период нет. Отчёт доступен для кампаний с оплатой за клик в поиске. Проверьте «Поисковые фразы» в синхронизации.'
    : 'За этот период нет рекламных данных. Выберите другие даты или проверьте синхронизацию.';
  return {
    data, title, dates, source, kind, period, loading, refresh, message, account,
    showLink: !loading && !accounts.error && (!accounts.accounts.length || (account && !account.perfConnected)),
    canRefresh: enabled || !!accounts.error,
    requestedDays: range ? periodDays(range) : 0,
  };
}

function Summary({ kind, total }: { kind: AdKind; total: AdSummary }) {
  const fmt = useAdFormatting();
  const phrases = kind === 'search-phrases';
  const campaign = kind === 'campaigns';
  const c = total.coverage;
  const partialExpense = c && c.expenseDays < c.requested;
  const partialSku = c && c.attributionDays < c.requested && total.ordersKopecks !== null;
  const items = phrases ? [
    ['Запросы', fmt.qty(total.count)], ['Показы', fmt.qty(total.views)],
    ['Клики', fmt.qty(total.clicks)], ['CTR', fmt.pct(total.ctrPct)],
  ] : [
    [campaign ? (partialExpense ? 'Расход · неполный' : 'Общий расход') : 'Расход по SKU', fmt.money(total.expenseKopecks)],
    [partialSku ? 'Из рекламы, шт. · часть' : 'Из рекламы, шт.', fmt.qty(total.orders)],
    [partialSku ? 'По рекламе · часть' : 'По рекламе', fmt.money(total.ordersKopecks)],
    ['ДРР по рекламе', fmt.pct(total.drrPct)],
  ];
  return (
    <dl className="grid shrink-0 grid-cols-[repeat(auto-fit,minmax(min(105px,100%),1fr))] gap-x-2 gap-y-1 border-y border-border/60 bg-muted/25 px-3 py-2">
      {items.map(([label, value], i) => (
        <div key={label}>
          <dt className="text-[11px] text-muted-foreground">{label}</dt>
          <dd className={'break-words text-sm font-semibold tabular-nums ' +
            (i === 0 && !phrases ? 'text-orange-700 dark:text-orange-300' : '')}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function AdFrame({ model, children, controls }: {
  model: ReturnType<typeof useAdReport>;
  children: ReactNode;
  controls?: ReactNode;
}) {
  const { title, account, dates, source, data, kind, period, loading, message, requestedDays } = model;
  const { money } = useAdFormatting();
  const summary = data?.summary;
  const coverage = summary?.coverage;
  const sales = data?.buyerCoverage;
  const noSync = account?.perfStatus === 'error';
  const partial = !!summary && summary.days < requestedDays;
  const isTop = kind === 'top-ads';
  const isCampaign = kind === 'campaigns';
  return (
    <Card className="flex h-full min-w-0 flex-col overflow-auto p-0 text-xs" aria-busy={loading}>
      <header className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
        <h3 className="mr-auto min-w-0 break-words text-[13px] font-semibold">{title}</h3>
        <div className="flex max-w-full flex-wrap items-center gap-1">
          <PeriodPicker value={period.period} onChange={(v) => period.setOverride(override(v))}
            compact collapsed maxDays={400} />
          {period.isOverride && (
            <button type="button" className="rounded px-1.5 py-1 text-[11px] text-blue-700 hover:bg-muted dark:text-blue-300"
              onClick={period.resetToGlobal} title="Вернуть период страницы">К периоду страницы</button>
          )}
          {model.canRefresh && (
            <button type="button" onClick={model.refresh} disabled={loading} aria-label={'Обновить блок «' + title + '»'}
              title="Заново прочитать сохранённый отчёт" className="rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50">
              <RefreshCw aria-hidden className={'size-3.5 ' + (loading ? 'motion-safe:animate-spin' : '')} />
            </button>
          )}
        </div>
        <p className="w-full [overflow-wrap:anywhere] text-[11px] leading-4 text-muted-foreground">
          {[dates, account?.name, source].filter(Boolean).join(' · ')}
        </p>
      </header>
      {noSync && !loading && (
        <p role="status" className="px-3 pb-1 text-amber-800 dark:text-amber-300">
          Последняя синхронизация Performance завершилась с ошибкой.
        </p>
      )}
      {message ? (
        <div role="status" className="m-auto max-w-sm px-4 py-5 text-center leading-5 text-muted-foreground">
          <p>{message}</p>
          {model.showLink && <Link className="font-medium text-primary hover:underline" href="/app/settings/integrations">Открыть интеграции</Link>}
        </div>
      ) : data && summary && (
        <>
          <Summary kind={kind} total={summary} />
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-[11px] leading-4 text-muted-foreground">
            <div className="min-w-0 flex-1 basis-52">
              {isCampaign && <p>
                {summary.moneyKopecks !== null && <>Деньги {money(summary.moneyKopecks)} · Бонусы {money(summary.bonusKopecks)}. </>}
                {summary.attributionExpenseKopecks !== null
                  ? <>Расход в отчёте по SKU {money(summary.attributionExpenseKopecks)}. Продажи по рекламе не прибавляются к оплатам покупателей.</>
                  : 'Нет отчёта по продажам SKU.'}
                {' '}Статусы и бюджеты на последнюю синхронизацию.
              </p>}
              {coverage && (coverage.expenseDays < coverage.requested || coverage.attributionDays < coverage.requested) && (
                <p className="text-amber-800 dark:text-amber-300">{campaignCoverage(coverage)}
                  {coverage.attributionDays < coverage.requested && <> Общая ДРР промо недоступна.</>}
                  {' '}Неполные суммы в формулы не передаются.
                </p>
              )}
              {isTop && <p>«Все оплаты» — деньги покупателей до возвратов. Performance отдельно показывает продажи, которые Ozon связал с рекламой. В выручку они повторно не входят.</p>}
              {kind === 'search-phrases' && <p>Поиск с оплатой за клик. Ozon передаёт показы и клики без сумм продаж и расходов.</p>}
              {!isCampaign && summary.count !== null && data.rows.length < summary.count &&
                <p>Показано {data.rows.length} из {summary.count} {isTop ? 'по расходу' : 'по кликам'}. Итоги по всем строкам.</p>}
              {!coverage && partial && <p className="text-amber-800 dark:text-amber-300">Дней с данными Performance — {summary.days} из {requestedDays}
                {summary.through && <>, по {summary.through.split('-').reverse().join('.')}</>}.</p>}
              {sales && (sales.days < sales.requested || sales.rejected > 0) &&
                <p className="text-amber-800 dark:text-amber-300">Дней с начислениями — {sales.days} из {sales.requested}.
                  {sales.rejected > 0 && <> Пропущено позиций — {sales.rejected}.</>}</p>}
            </div>
            {controls}
          </div>
          {children}
        </>
      )}
    </Card>
  );
}

export type AdColumn<Row> = {
  key: string;
  label: string;
  width: number;
  hint?: string;
  text?: boolean;
  value: (row: Row) => number | string | null;
  render: (row: Row) => ReactNode;
};

// Keep a single keyboard-accessible scroll region for both axes, including at phone widths.
export function AdTable<Row>({ label, rows, columns, rowKey, resizable }: {
  label: string;
  rows: Row[];
  columns: AdColumn<Row>[];
  rowKey: (row: Row) => string;
  resizable?: boolean;
}) {
  const { width } = useBlockSize();
  const compact = width > 0 && width < 480;
  const [sort, setSort] = useState({ key: columns.some((c) => c.key === 'expense') ? 'expense' : 'clicks', asc: false });
  const [widths, setWidths] = useState<Record<string, number>>({});
  const drag = useRef<{ x: number; width: number } | null>(null);
  const active = columns.find((c) => c.key === sort.key);
  const ordered = useMemo(() => {
    if (!active) return rows;
    return [...rows].sort((a, b) => {
      const left = active.value(a);
      const right = active.value(b);
      if (left == null || right == null) return Number(left == null) - Number(right == null);
      const diff = typeof left === 'number' && typeof right === 'number'
        ? left - right : String(left).localeCompare(String(right), 'ru');
      return sort.asc ? diff : -diff;
    });
  }, [active, rows, sort.asc]);
  const sizes = columns.map((column, index) => {
    const target = widths[column.key] ?? column.width;
    return compact && index === 0 ? Math.min(target, 138) : target;
  });
  const resize = (key: string, next: number) => setWidths((prev) => ({
    ...prev, [key]: Math.min(420, Math.max(76, next)),
  }));
  return (
    <div role="region" aria-label={label} tabIndex={0}
      className="min-h-28 min-w-0 flex-1 overflow-auto border-t border-border/60 pb-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <table className="min-w-full table-fixed border-separate border-spacing-0 text-[11px] tabular-nums" style={{ width: sizes.reduce((a, b) => a + b, 0) }}>
        <caption className="sr-only">{label}</caption>
        <colgroup>{columns.map((c, i) => <col key={c.key} style={{ width: sizes[i] }} />)}</colgroup>
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th key={c.key} scope="col" aria-sort={active === c ? (sort.asc ? 'ascending' : 'descending') : 'none'}
                className={'sticky top-0 bg-muted font-medium text-muted-foreground ' + (i ? 'z-10' : 'left-0 z-20 border-r border-border/60')}>
                <button type="button" title={c.hint ?? c.label}
                  onClick={() => setSort({ key: c.key, asc: active === c ? !sort.asc : !!c.text })}
                  className={'flex min-h-8 w-full items-center gap-1 px-2 py-1 hover:text-foreground focus-visible:outline-offset-[-2px] ' +
                    (c.text ? 'text-left ' : 'justify-end text-right ') + (active === c ? 'text-foreground' : '')}>
                  {c.label}
                  {active === c ? (sort.asc ? <ArrowUp className="size-3 shrink-0" /> : <ArrowDown className="size-3 shrink-0" />) :
                    <ArrowUpDown className="size-3 shrink-0 opacity-50" />}
                </button>
                {resizable && (
                  <span role="separator" tabIndex={0} aria-label={'Ширина столбца «' + c.label + '»'}
                    aria-orientation="vertical" aria-valuenow={sizes[i]} aria-valuemin={76} aria-valuemax={420}
                    className="absolute inset-y-0 right-0 w-1.5 cursor-col-resize touch-none border-r border-border/70 hover:bg-primary/20 focus-visible:bg-primary/30"
                    onKeyDown={(e) => {
                      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                      e.preventDefault();
                      resize(c.key, sizes[i] + (e.key === 'ArrowLeft' ? -12 : 12));
                    }}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      e.currentTarget.setPointerCapture(e.pointerId);
                      drag.current = { x: e.clientX, width: sizes[i] };
                    }}
                    onPointerMove={(e) => {
                      if (e.currentTarget.hasPointerCapture(e.pointerId) && drag.current)
                        resize(c.key, drag.current.width + e.clientX - drag.current.x);
                    }}
                    onLostPointerCapture={() => { drag.current = null; }} />
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ordered.map((row) => (
            <tr key={rowKey(row)} className="group/row">
              {columns.map((c, i) => (
                <td key={c.key} className={'border-b border-border/50 px-2 py-2 align-middle group-hover/row:bg-muted ' +
                  (i === 0 ? 'sticky left-0 z-[1] border-r bg-card font-medium ' : '') +
                  (c.text ? 'break-words text-left' : 'text-right [overflow-wrap:anywhere]')}>
                  {c.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
