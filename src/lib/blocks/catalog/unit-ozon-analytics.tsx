// PURPOSE: Ozon product sales, refunds, postings and advertising for one applied Moscow period.
'use client';

import { selectOzonShop } from '@/lib/marketplaces/ozon/shop-selection';

import { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, CloudDownload, Download, Loader2, RefreshCw, Search, Sigma, X } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { PeriodPicker } from '@/components/blocks/period-picker';
import { useBlockSize } from '@/components/blocks/block-size';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import { OzonSyncDialog } from '@/components/marketplaces/ozon-sync-dialog';
import { DropdownSelect } from '@/components/unit-economics/dropdown-select';
import {
  OzonAnalyticsTable, formatProductValue, orderedProductColumns, productWorksheet,
  type AnalyticsContext, type TableSort,
} from '@/components/unit-economics/ozon-analytics-table';
import {
  ANALYTICS_FILTERS, applyAnalyticsFilter, filterAvailable, searchProducts, type AnalyticsFilterId,
} from '@/components/unit-economics/ozon-analytics-filters';
import { OzonAnalyticsSettingsForm } from '@/components/unit-economics/ozon-analytics-settings-form';
import { useMarketplaceAccounts } from '@/lib/marketplaces/use-accounts';
import { validSalesRequest } from '@/lib/marketplaces/ozon/query-period';
import { productCostSummary, productFields } from './unit-ozon-analytics-queries';
import type { OzonAnalyticsResponse } from '@/lib/marketplaces/ozon/product-analytics';
import { addDays, mskDayOf } from '@/lib/metrics/period';
import { reportCostQuery, warehouseCostsHref, warehouseOzonHref } from '@/lib/stock/cost-window';
import { useStockChangedListener } from '../use-stock-changed';
import {
  OzonAnalyticsBlockConfigSchema, describeOzonQueryPeriod, ozonPeriodToSearchParams, resolveOzonAnalyticsPeriod,
  type OzonQueryPeriod,
} from './unit-ozon-analytics-types';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';
import { useBlockValuePublisher, formatPeriodKey } from '../values';
import { useBlockPeriod, type PeriodOverride } from '../use-block-period';
import { ozonPeriodOverride, ozonPeriodPatch, parsePeriodValue } from '../analytics-period';
import { useOzonSyncListener } from '../use-ozon-sync-listener';

const parseConfig = (raw: unknown) => OzonAnalyticsBlockConfigSchema.parse(raw ?? {});
const rub = (value: number | null) => formatProductValue(value, 'rub');
const qty = (value: number) => formatProductValue(value, 'number');
const pct = (value: number | null) => formatProductValue(value, 'percent');
const interval = (period: OzonQueryPeriod) => describeOzonQueryPeriod(period).replace(/MS[CK]/, 'МСК');
const control = 'inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50';

function adsSourceLabel(report: OzonAnalyticsResponse) {
  if (report.adsSource === 'none') return 'Нет отчёта по расходам';
  if (report.adsSource === 'transactions-heuristic') return 'Оценка по операциям';
  if (report.adsSource === 'performance') return 'Отчёты по SKU и CPO';
  return report.coverage.adsDays === report.coverage.requested ? 'Кабинет Performance' : 'Неполный отчёт Performance';
}

function productContext(data: OzonAnalyticsResponse, useOzonTurnover: boolean): AnalyticsContext {
  return {
    useOzonTurnover, periodDays: data.coverage.requested, totalRevenue: data.totals.revenueRub,
    salesComplete: data.coverage.salesComplete, matched: data.coverage.unmatched === 0,
    hasPaymentsData: data.coverage.days > 0, hasDrrData: data.coverage.comparable && data.coverage.productAdsComplete && !data.coverage.unmatched,
    cpoAllocated: data.coverage.cpoAllocated,
    hasAdsData: !data.coverage.missingCpcDays && (data.adsSource === 'expense' || data.adsSource === 'performance'),
  };
}

function details(report: OzonAnalyticsResponse) {
  const { totals: t, coverage: c, adsSource } = report;
  const summary = [
    'Оплаты и возвраты учтены по дате начисления. После возвратов ещё предстоит вычесть услуги, закупки и налоги.',
    'Отправления считаются по дате заказа, включая товары в пути. Один заказ с разными SKU попадает в несколько строк.',
    'Себестоимость продаж учитывает цены и состав на дату продажи. У проведённых FBS берём сумму списания. Возврат уменьшает затраты по исходной продаже. Текущая цена товара показана отдельно.',
  ];
  if (adsSource === 'none') summary.push('Нет данных о рекламе. Проверьте подключение Performance и синхронизацию рекламных отчётов.');
  if (adsSource !== 'none') summary.push(
    'ДРР магазина — расход с бонусами, делённый на оплаты до возвратов. ДРР строк основана на расходе по товарам.',
  );
  if (adsSource === 'expense') summary.push(
    'За дни с отчётом кабинета потрачено деньгами ' + rub(t.adsMoneyRub) + ', бонусами ' + rub(t.adsBonusRub) + '.',
  );
  if (adsSource === 'expense' || adsSource === 'performance') {
    summary.push('По отчётам SKU ' + rub(t.adsCpcRub) + ', за заказы (CPO) ' + rub(t.adsCpoRub) + '.');
    if (t.splitGapRub != null) summary.push('Расход по SKU и CPO минус расход кабинета за сопоставимые дни — ' + rub(t.splitGapRub) + '.');
    if (t.correctionRub) summary.push('Корректировки кампаний без SKU ' + rub(t.correctionRub) +
      '. Остаток разницы после корректировок ' + rub(t.residualRub ?? 0) + '. В расход магазина они уже входят.');
    if (c.unmatchedAdsRub !== 0) summary.push('Расход без привязки к товарам — ' + rub(c.unmatchedAdsRub) + '.');
    summary.push('CPC и CPM считаются по отчёту SKU без CPO. Знак ≈ означает распределение CPO по доле положительных оплат.');
  }
  if (c.rejected) summary.push('Исключено позиций с неподтверждённой ценой или валютой — ' + qty(c.rejected) + '.');
  if (c.unmatched) summary.push('SKU без однозначной привязки к товару — ' + qty(c.unmatched) + '. Они вошли только в сводку.');
  if (c.missingCosts) summary.push('Не хватает данных о затратах на дату продажи у ' + qty(c.missingCosts) + ' SKU.');
  return summary;
}

function Summary({ report, accountId }: { report: OzonAnalyticsResponse; accountId: string }) {
  const { width } = useBlockSize();
  const { coverage: c, totals: t } = report;
  const paid = c.days > 0;
  const ads = report.adsSource !== 'none';
  const discrepancy = c.unmatched > 0 || c.unmatchedAdsRub !== 0 || Boolean(t.splitGapRub) || Boolean(t.absoluteResidualRub);
  const cards = [
    { label: 'Оплаты до возвратов', value: paid ? rub(t.revenueRub) : '—',
      note: paid ? qty(t.soldUnits) + ' шт.' + (t.averagePriceRub != null ? ' · ' + rub(t.averagePriceRub) + ' за шт.' : '') : 'Нет начислений',
      color: 'text-emerald-700 dark:text-emerald-300' },
    { label: 'После возвратов', value: paid ? rub(t.afterRefundsRub) : '—',
      note: paid ? 'Возвраты ' + rub(t.refundsRub) + ' · ' + qty(t.returnedUnits) + ' шт.' : '',
      color: t.afterRefundsRub < 0 ? 'text-rose-700 dark:text-rose-300' : '' },
    { label: 'Реклама магазина', value: ads ? rub(t.adsRub) : '—', note: adsSourceLabel(report),
      color: 'text-orange-700 dark:text-orange-300' },
    { label: 'ДРР магазина', value: c.comparable ? pct(t.drrPct) : '—',
      note: !c.comparable ? 'Неполные данные' : t.drrPct === null ? 'Нет оплат' : 'От оплат до возвратов' },
  ];
  return (
    <div className="shrink-0 border-y border-border/60">
      <dl className={'grid gap-x-3 gap-y-2 bg-muted/25 px-3 py-2 ' +
        (width > 0 && width < 600 ? 'grid-cols-2' : 'grid-cols-4')}>
        {cards.map((card) => (
          <div key={card.label} className="min-w-0 [overflow-wrap:anywhere]">
            <dt className="text-[11px] text-muted-foreground">{card.label}</dt>
            <dd className={'text-[15px] font-semibold tabular-nums ' + (card.color ?? '')}>{card.value}</dd>
            {card.note && <dd className="text-[11px] text-muted-foreground">{card.note}</dd>}
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-3 py-1.5 text-[11px] leading-4 text-muted-foreground">
        <span>Активные отправления <b className="font-medium text-foreground">{qty(t.delivered)}</b> · FBO {qty(t.deliveredFbo)} · FBS {qty(t.deliveredFbs)}</span>
        <span>Дней с начислениями {c.days}/{c.requested} · с расходом кабинета {c.adsDays}/{c.requested}</span>
        {!c.comparable && (
          <span className="text-amber-800 dark:text-amber-300">
            {c.currentDay ? 'Сегодняшний день ещё идёт. Для ДРР выберите период по вчера.' :
              'Для ДРР нужны начисления и расход за каждый день.'}
          </span>
        )}
        {c.cpoAllocated === false && <span className="text-amber-800 dark:text-amber-300">
          Не удалось распределить CPO по оплатам. По товарам доступен только прямой расход из отчёта SKU.
        </span>}
        {!!t.absoluteResidualRub && <span className="text-amber-800 dark:text-amber-300">
          После корректировок остаются расхождения по дням и магазинам на {rub(t.absoluteResidualRub)}. ДРР по товарам недоступна.
        </span>}
        {c.missingCpcDays > 0 && <span className="text-amber-800 dark:text-amber-300">
          Дней без детализации по рекламируемым SKU · {c.missingCpcDays}. ДРР по товарам недоступна.
        </span>}
        <Link href={warehouseCostsHref(reportCostQuery(report.period, accountId, mskDayOf(new Date())),
          c.missingCosts ? 'missing' : undefined)} className="font-medium text-blue-700 hover:underline dark:text-blue-300">
          {c.missingCosts > 0 ? 'Заполнить себестоимость · ' + qty(c.missingCosts) + ' SKU' :
            c.costs?.mixed ? 'Проверить НДС на складе' :
              c.salesComplete && c.costs?.netKopecks != null ? 'Себестоимость продаж ' + rub(c.costs.netKopecks / 100) : 'Цены и комплекты'}
        </Link>
        {!!c.costs?.estimated && <span>Оценка по средней стоимости · {qty(c.costs.estimated)} SKU</span>}
        {!!c.costs?.unresolvedReturns && <Link href={warehouseOzonHref(accountId)} className="text-amber-800 hover:underline dark:text-amber-300">
          Проверить возвраты FBS · {qty(c.costs.unresolvedReturns)} шт.
        </Link>}
        <details className="min-w-0">
          <summary className="cursor-pointer rounded font-medium text-blue-700 hover:underline dark:text-blue-300">
            {discrepancy ? 'Почему итоги отличаются' : 'Как считаем'}
          </summary>
          <ul className="mt-1.5 max-w-prose list-disc space-y-1 pb-1 pl-4">
            {details(report).map((note) => <li key={note}>{note}</li>)}
          </ul>
        </details>
      </div>
    </div>
  );
}

function publisher(report: OzonAnalyticsResponse | null) {
  const t = report?.totals;
  const paid = Boolean(report?.coverage.salesComplete);
  const hasAds = Boolean(report?.coverage.adsComplete);
  const comparable = Boolean(report?.coverage.comparable);
  const bySku = comparable && report?.coverage.productAdsComplete && !report.coverage.unmatched;
  const fields = productFields(report);
  return {
    ...Object.fromEntries(fields.map((field) => [field.name, field.value])),
    __money: fields.filter((field) => field.format === 'money').map((f) => f.name).join(','),
    __labels: fields.map((f) => f.name + '=' + f.label).join(','),
    __aiContext: report && t ? [
      'Сводка магазина Ozon', interval(report.period),
      paid ? 'Оплаты до возвратов ' + rub(t.revenueRub) + ', после возвратов ' + rub(t.afterRefundsRub) : 'Начисления за период неполные',
      'Активные отправления ' + qty(t.delivered) + ', в том числе в пути',
      hasAds ? 'Реклама магазина ' + rub(t.adsRub) + ', ДРР ' + pct(comparable ? t.drrPct : null) : 'Данные о рекламе за период неполные',
      bySku ? 'Полные дни' : 'Данные по товарам неполные',
      'CPO по SKU — оценка. Затраты рассчитаны по датам продаж при наличии цен. Для результата после услуг откройте сверку месяца.',
    ].join(' · ') : null,
  };
}

async function downloadReport(
  report: OzonAnalyticsResponse, shop: string, view: Parameters<typeof productWorksheet>[1],
  filter: string, search: string,
) {
  const { utils, writeFile } = await import('xlsx');
  const { coverage: c, totals: t, period } = report;
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, productWorksheet(utils, view), 'Товары');
  const payments = c.days > 0;
  const ads = report.adsSource !== 'none';
  const costs = productCostSummary(report);
  const data = [
    ['Магазин Ozon', shop],
    ['Период включительно', interval(period)],
    ['Фильтр таблицы', filter],
    ['Поиск', search.trim()],
    ['Видимые строки', view.rows.length],
    ['Товаров в каталоге', report.rows.length],
    ['Сводка по магазину', 'Без фильтра товаров'],
    ['Оплаты до возвратов, ₽', payments ? t.revenueRub : null],
    ['Продано, шт.', payments ? t.soldUnits : null],
    ['Средняя цена покупки, ₽', payments ? t.averagePriceRub : null],
    ['Возвраты, ₽', payments ? t.refundsRub : null],
    ['Возвращено по начислениям, шт.', payments ? t.returnedUnits : null],
    ['После возвратов, ₽', payments ? t.afterRefundsRub : null],
    ['Себестоимость продаж после возвратов, ₽', costs.amountRub],
    ['SKU с неполными затратами', costs.missing],
    ['SKU с оценочной себестоимостью', costs.estimated],
    ['Возвраты FBS без подтверждения на складе, шт.', costs.unresolvedReturns],
    ['База НДС для себестоимости', costs.basis],
    ['Активные отправления', t.delivered],
    ['Отменённые отправления', t.cancelled],
    ['Возвращённые отправления', t.returned],
    ['Реклама магазина, ₽', ads ? t.adsRub : null],
    ['Деньгами по отчёту кабинета, ₽', report.adsSource === 'expense' ? t.adsMoneyRub : null],
    ['Бонусами по отчёту кабинета, ₽', report.adsSource === 'expense' ? t.adsBonusRub : null],
    ['Расход по SKU, ₽', view.hasAdsData ? t.adsCpcRub : null],
    ['CPO магазина, ₽', view.hasAdsData ? t.adsCpoRub : null],
    ['Без привязки к товару, ₽', view.hasAdsData ? c.unmatchedAdsRub : null],
    ['SKU и CPO минус расход кабинета, ₽', t.splitGapRub],
    ['Корректировки без привязки к товару, ₽', t.correctionRub],
    ['Разница после корректировок, ₽', t.residualRub],
    ['Сумма абсолютных расхождений по магазинам и дням, ₽', t.absoluteResidualRub],
    ['Распределение CPO по SKU', c.cpoAllocated ? 'Доступно' : 'Недостаточно подтверждённых оплат'],
    ['Дней без рекламной детализации по SKU', c.missingCpcDays],
    ['ДРР магазина, %', c.comparable && t.drrPct != null ? { t: 'n', v: t.drrPct / 100, z: '0.00%' } : null],
    ['Дней в периоде', c.requested],
    ['Дней с начислениями', c.days],
    ['Дней с расходом кабинета', c.adsDays],
    ['Рекламные данные', adsSourceLabel(report)],
    ['Покрытие по магазину', c.comparable ? 'Полное' : 'Неполное, ДРР недоступна'],
    ['Покрытие по товарам', view.hasDrrData ? 'Полное' : 'Неполное, ДРР недоступна'],
    ['Сегодня в выборке', c.currentDay ? 'Да, день ещё не завершён' : 'Нет'],
    ['Как читать отчёт', 'Пустая ячейка означает отсутствие показателя.'],
    ...details(report).map((note) => ['', note]),
    ...orderedProductColumns(view.enabledColumns, view.pinnedColumns).map((col) => [col.label, col.hint]),
  ];
  const summary = utils.aoa_to_sheet(data);
  summary['!cols'] = [{ wch: 42 }, { wch: 140 }];
  utils.book_append_sheet(workbook, summary, 'Сводка магазина');
  writeFile(workbook, 'ozon-analytics_' + period.fromDate + '_' + addDays(period.toDateExclusive, -1) + '.xlsx');
}

function RenderOzonAnalytics({ instance, tenantId, onConfigChange }: BlockRenderProps) {
  const config = useMemo(() => parseConfig(instance.config), [instance.config]);
  const savePeriod = useCallback((next: PeriodOverride | null) => {
    onConfigChange?.({ ...config, ...ozonPeriodPatch(next) });
  }, [config, onConfigChange]);
  const period = useBlockPeriod({
    instanceId: instance.id,
    configMode: config.periodMode,
    configOverride: ozonPeriodOverride(config, '30d'),
    onConfigChange: savePeriod,
  });
  const { accounts, loading: shopsLoading, error: shopsError, reload } = useMarketplaceAccounts({ marketplace: 'ozon' });
  const account = selectOzonShop(accounts, config.accountId);
  const selection = parsePeriodValue(period.period, 400);
  const requested = selection && resolveOzonAnalyticsPeriod(selection.preset, selection.customFrom, selection.customTo);
  const range = validSalesRequest(requested, null) ? requested : null;
  const url = range && account
    ? '/api/marketplaces/analytics/ozon?' + ozonPeriodToSearchParams(range, { accountId: account.id, compare: 'previous' })
    : null;
  const enabled = period.ready && Boolean(url) && !shopsError;
  const query = useQuery({
    queryKey: ['ozon-product-analytics', tenantId, url],
    enabled, retry: false, staleTime: 0, gcTime: 60_000, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!range || !url) throw new Error('Проверьте магазин и период.');
      const res = await fetch(url, { signal, cache: 'no-store' });
      if (!res.ok) throw new Error('Ошибка запроса.');
      const report: OzonAnalyticsResponse = await res.json();
      if (!report.ok || !Array.isArray(report.rows) || !report.totals || !report.coverage ||
        report.period?.fromDate !== range.fromDate || report.period.toDateExclusive !== range.toDateExclusive ||
        report.period.timezone !== range.timezone) throw new Error('Проверьте период отчёта.');
      return report;
    },
  });
  const { refetch } = query;
  const refresh = useCallback(() => {
    if (enabled) void refetch();
    if (shopsError || !account || account.perfStatus === 'error') void reload();
  }, [enabled, refetch, shopsError, account, reload]);
  useOzonSyncListener(refresh);
  useStockChangedListener(refresh);
  const loading = !period.ready || shopsLoading || (enabled && query.isFetching);
  useReportBlockLoading(loading);
  const report = enabled && !loading && query.isSuccess ? query.data : null;
  const published = useMemo(() => publisher(report), [report]);
  const title = instance.appearance?.title || (config.title === 'Ozon · Аналитика' ? 'Товары' : config.title);
  useBlockValuePublisher(instance.id, { ...published, label: title, __periodKey: formatPeriodKey(period.period) });

  const [syncOpen, setSyncOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [sortBy, setSort] = useState<TableSort | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<{ preset: AnalyticsFilterId; selected: AnalyticsFilterId } | null>(null);
  const current = filter?.preset === config.defaultFilter ? filter.selected : config.defaultFilter;
  function chooseFilter(selected: AnalyticsFilterId) {
    setFilter({ preset: config.defaultFilter, selected });
  }
  const context = useMemo(() => report ? productContext(report, config.useOzonTurnover) : {}, [report, config.useOzonTurnover]);
  const filters = useMemo(() => ANALYTICS_FILTERS.filter((f) => filterAvailable(f.id, context)), [context]);
  const active = filters.find((f) => f.id === current) ?? filters[0];
  const searched = useMemo(() => searchProducts(report?.rows ?? [], search), [report, search]);
  const rows = useMemo(() => applyAnalyticsFilter(searched, active.id, context), [searched, active.id, context]);
  const options = useMemo(() => filters.map((f) => ({
    value: f.id,
    label: f.label + ' · ' + qty(applyAnalyticsFilter(searched, f.id, context).length),
  })), [filters, searched, context]);
  const view = {
    ...context, rows, enabledColumns: config.visibleColumns, pinnedColumns: config.pinnedColumns,
    showTotalsRow: config.showTotalsRow,
    sort: sortBy && config.visibleColumns.includes(sortBy.key) ? sortBy : null,
  };
  async function exportTable() {
    if (exporting || !rows.length || !report || !account) return;
    setExportError(null);
    setExporting(true);
    try {
      await downloadReport(report, account.name, view, active.label, search);
    } catch {
      setExportError(url);
    } finally {
      setExporting(false);
    }
  }
  const message = loading ? 'Загружаем товары…'
    : shopsError ? 'Не удалось получить список магазинов.'
    : !account ? accounts.length ? 'Выберите магазин Ozon в настройках блока.' : 'Подключите магазин Ozon.'
    : !range ? 'Проверьте даты. Можно выбрать от 1 до 400 дней.'
    : query.isError ? 'Не удалось загрузить таблицу. Обновите данные.'
    : null;
  const resetFilter = () => { setSearch(''); chooseFilter('all'); };
  const onSyncComplete = useCallback(({ status }: { status: string }) => {
    if (status !== 'error') window.dispatchEvent(new Event('ozon-sync-completed'));
  }, []);

  return (
    <>
      <Card className="flex h-full min-w-0 flex-col overflow-auto p-0 text-xs" aria-busy={loading}>
        <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
          <div className="mr-auto min-w-0 [overflow-wrap:anywhere]">
            <h3 className="text-[13px] font-semibold">{title}</h3>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {[account?.name, range && period.ready ? interval(range) : null].filter(Boolean).join(' · ')}
            </p>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            <PeriodPicker compact collapsed maxDays={400} value={period.period}
              onChange={(next) => period.setOverride({
                preset: next.preset, customFrom: next.customFrom ?? null, customTo: next.customTo ?? null,
              })} />
            {period.isOverride && (
              <button type="button" onClick={period.resetToGlobal} title="Вернуть период страницы"
                className="rounded p-1 text-[11px] text-blue-700 hover:bg-muted dark:text-blue-300">К периоду страницы</button>
            )}
            <button type="button" onClick={refresh} disabled={loading || (!enabled && !shopsError && !!account)}
              className={control} aria-label="Обновить таблицу товаров" title="Заново прочитать сохранённые данные">
              <RefreshCw className={'size-3.5 ' + (loading ? 'motion-safe:animate-spin' : '')} aria-hidden />
            </button>
            <button type="button" onClick={() => setSyncOpen(true)} disabled={!account}
              className={control} title="Загрузить новые данные из Ozon">
              <CloudDownload className="size-3.5" aria-hidden />Из Ozon
            </button>
            <button type="button" onClick={exportTable} className={control}
              disabled={!report || !rows.length || exporting} title="Скачать видимые строки и сводку магазина">
              {exporting ? <Loader2 aria-hidden className="size-3.5 motion-safe:animate-spin" /> :
                <Download aria-hidden className="size-3.5" />} XLSX
            </button>
          </div>
        </header>
        {message ? (
          <div role="status" className="m-auto px-4 py-5 text-center leading-5 text-muted-foreground">
            <p>{message}</p>
            {!loading && !shopsError && !accounts.length && (
              <Link className="font-medium text-primary hover:underline" href="/app/settings/integrations">Открыть интеграции</Link>
            )}
          </div>
        ) : report && (
          <>
            {account && <Summary report={report} accountId={account.id} />}
            {active.id !== current && (
              <p className="px-3 py-1 text-[11px] text-muted-foreground">
                Для выбранного фильтра нужны данные за все дни. Показаны все товары.
              </p>
            )}
            {exportError && url === exportError && (
              <p role="alert" className="px-3 py-1 text-rose-700 dark:text-rose-300">Не удалось сохранить файл. Повторите выгрузку.</p>
            )}
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-3 py-1.5">
              <div className="flex h-8 min-w-0 max-w-sm flex-[1_1_195px] items-center gap-1.5 rounded-md border border-border/70 px-2 focus-within:ring-2 focus-within:ring-ring">
                <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <input type="search" aria-label="Поиск по товару, артикулу или SKU" placeholder="Товар, артикул или SKU"
                  className="min-w-0 flex-1 bg-transparent text-xs outline-none" value={search} maxLength={150}
                  onChange={(e) => setSearch(e.target.value)} />
              </div>
              <DropdownSelect value={active.id} options={options} triggerClassName="h-8 min-w-32 rounded-md text-xs"
                onChange={(next) => chooseFilter(next as AnalyticsFilterId)} />
              {(search || active.id !== 'all') && (
                <button type="button" className={control} aria-label="Сбросить поиск и фильтр" onClick={resetFilter}>
                  <X className="size-3.5" aria-hidden />
                </button>
              )}
              <span role="status" className="mr-auto text-[11px] text-muted-foreground">Показано {qty(rows.length)} из {qty(report.rows.length)}</span>
              {onConfigChange && (
                <button type="button" className={control + ' aria-pressed:bg-primary/5 aria-pressed:text-primary'}
                  aria-pressed={config.showTotalsRow} title="Итоги только по видимым товарам"
                  onClick={() => onConfigChange({ ...config, showTotalsRow: !config.showTotalsRow })}>
                  <Sigma className="size-3.5" aria-hidden />Итог строк
                </button>
              )}
            </div>
            {rows.length ? (
              <OzonAnalyticsTable {...view} onSortChange={setSort}
                showProductImage={config.showProductImage} showDrrColor={config.showDrrColor} showStockColor={config.showStockColor}
                onReorderColumns={onConfigChange ? (visibleColumns) => onConfigChange({ ...config, visibleColumns }) : undefined} />
            ) : (
              <div role="status" className="m-auto px-4 py-5 text-center leading-5 text-muted-foreground">
                {report.rows.length ? (
                  <>
                    <p>Подходящих товаров нет.</p>
                    <button type="button" className="font-medium text-primary hover:underline" onClick={resetFilter}>Показать все товары</button>
                  </>
                ) : 'Товары ещё не загружены. Проверьте синхронизацию каталога Ozon.'}
              </div>
            )}
          </>
        )}
      </Card>
      {account && (
        <OzonSyncDialog open={syncOpen} onOpenChange={setSyncOpen} accountId={account.id}
          defaultPreset="auto" onCompleted={onSyncComplete} />
      )}
    </>
  );
}

function UnitOzonAnalyticsSettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = useMemo(() => parseConfig(config), [config]);
  return (
    <OzonAnalyticsSettingsForm
      value={parsed}
      onChange={(next) => onChange(next)}
    />
  );
}

export const UnitOzonAnalyticsBlock: BlockDef = {
  type: 'unit.ozon-analytics',
  displayName: 'Ozon · Аналитика',
  description:
    'Оплаты до и после возвратов, отправления, реклама и запасы по товарам.',
  usesPeriod: true,
  category: 'tables',
  icon: BarChart3,
  defaultSize: { w: 12, h: 10 },
  minSize: { w: 6, h: 5 },
  minContentSize: { w: 270, h: 240 },
  pages: ['unit-economics-ozon-multi', '*'],
  configSchema: OzonAnalyticsBlockConfigSchema,
  defaultConfig: () => OzonAnalyticsBlockConfigSchema.parse({}),
  SettingsForm: UnitOzonAnalyticsSettingsForm,
  Render: RenderOzonAnalytics,
};
