// PURPOSE: Positive buyer payments by Ozon shop and SKU with separate negative corrections.

'use client';

import { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { Check, ChevronLeft, ChevronRight, Lock, PieChart, Search, X } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { useBlockSize } from '@/components/blocks/block-size';
import { PeriodPicker } from '@/components/blocks/period-picker';
import { formatPeriodKey, useBlockValuePublisher } from '@/lib/blocks/values';
import { usePagePeriod } from '@/lib/blocks/page-period-context';
import { useBlockPeriod, type PeriodOverride } from '@/lib/blocks/use-block-period';
import {
  OZON_MAX_PERIOD_DAYS, ozonPeriodOverride, ozonPeriodPatch, parsePeriodValue,
} from '@/lib/blocks/analytics-period';
import {
  describeOzonQueryPeriod, ozonPeriodToSearchParams, resolveOzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';
import { storeLabel } from '@/lib/marketplaces/ozon/stock-analytics';
import { StockAccountSetting, StockNotice, StockReload, useStockData } from './unit-ozon-stock-clusters';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';
import type { OzonAbcResponse } from '@/app/api/marketplaces/ozon/abc/route';

export const OzonAbcBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodMode: z.enum(['global', 'override']).optional(),
  periodPreset: z.enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom']).default('30d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
});

const GROUPS = {
  A: { bar: 'bg-emerald-500', badge: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' },
  B: { bar: 'bg-blue-500', badge: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300' },
  C: { bar: 'bg-slate-400', badge: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
};
type Group = keyof typeof GROUPS;
type Filter = Group | 'all' | 'corrections';
const PAGE_SIZE = 25;
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', minimumFractionDigits: 2 });
const percent = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const money = (kopecks: number) => rub.format(kopecks / 100);
const pct = (value: number) => `${percent.format(value)}%`;

function Coverage({ data }: { data: OzonAbcResponse }) {
  const { coverage } = data;
  const dates = (date: string) => date.split('-').reverse().join('.');
  return (
    <div className="space-y-1 text-[11px] text-muted-foreground">
      <div className="flex flex-wrap justify-between gap-x-3">
        <span className="min-w-0 break-words font-medium text-foreground">
          {storeLabel(data.stores)}
          {data.stores.some((s) => s.status !== 'active') && ' · магазин неактивен'}
        </span>
        <span className="tabular-nums">{describeOzonQueryPeriod(data.period)}</span>
      </div>
      {!coverage.complete && (
        <div className="space-y-1 rounded-md bg-amber-50 px-2 py-1.5 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
          <p>Неполные данные · дней с начислениями по всем магазинам {coverage.days} из {coverage.requested}
            {coverage.rejected > 0 && ` · исключено строк ${coverage.rejected}`}
          </p>
          {coverage.gaps.length > 0 && (
            <details>
              <summary className="cursor-pointer hover:underline">Даты без полных данных</summary>
              <p className="pt-1">{coverage.gaps.map(({ from, to }) =>
                from === to ? dates(from) : `${dates(from)}–${dates(to)}`).join(', ')}</p>
            </details>
          )}
          <p>Пока доступны только предварительные группы. В связанные ячейки суммы не передаются.</p>
          <Link href="/app/settings/integrations" className="inline-block font-medium underline underline-offset-2">
            Проверить синхронизацию
          </Link>
        </div>
      )}
      {coverage.unmatched > 0 && (
        <p>Без однозначной привязки к карточке · {coverage.unmatched} SKU. Их суммы учтены по номеру SKU.</p>
      )}
    </div>
  );
}

function Badge({ group }: { group: Group }) {
  return (
    <span className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold ${GROUPS[group].badge}`}>
      {group}
    </span>
  );
}

function Ranking({ data, compact }: { data: OzonAbcResponse; compact: boolean }) {
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<Filter>('all');
  const [page, setPage] = useState(0);
  const shopNames = useMemo(() => new Map(data.stores.map((shop, index) =>
    [shop.id, data.stores.length > 1 ? `${index + 1} · ${shop.name}` : shop.name])), [data.stores]);
  const correctionsOnly = data.rows.length === 0 && data.corrections.length > 0;
  const filter = correctionsOnly ? 'corrections' :
    selection === 'corrections' && !data.corrections.length ? 'all' : selection;
  const corrections = filter === 'corrections';
  const chooseFilter = (next: Filter) => {
    setSelection(next === selection ? 'all' : next);
    setPage(0);
  };
  const search = (value: string) => {
    setQuery(value);
    setPage(0);
  };
  const filtered = useMemo(() => {
    const text = query.trim().toLowerCase();
    const rows = filter === 'corrections'
      ? data.corrections.map((r) => ({ ...r, group: null, sharePct: null, cumulativeSharePct: null }))
      : data.rows.filter((r) => filter === 'all' || r.group === filter);
    return text ? rows.filter((r) => [r.offerId, r.name, r.sku, shopNames.get(r.accountId)]
      .some((v) => v?.toLowerCase().includes(text))) : rows;
  }, [query, filter, data, shopNames]);
  const pages = Math.ceil(filtered.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pages - 1));
  const start = current * PAGE_SIZE;
  const visible = filtered.slice(start, start + PAGE_SIZE);
  const showShops = data.stores.length > 1;
  const moneyPresent = data.rows.length > 0 || data.corrections.length > 0 || data.refundsKopecks > 0;
  const product = (r: (typeof visible)[number]) => (
    <div className="min-w-0 text-left [overflow-wrap:anywhere]">
      <div className="line-clamp-2 font-medium" title={r.name ?? undefined}>{r.name ?? r.offerId}</div>
      <p className="text-[11px] text-muted-foreground">
        {r.name && r.offerId !== `SKU ${r.sku}` && `${r.offerId} · `}
        {(r.name || r.offerId !== `SKU ${r.sku}`) && `SKU ${r.sku}`}
        {!r.matched && ' · без карточки'}
      </p>
      {showShops && <p className="text-[11px] text-muted-foreground">{shopNames.get(r.accountId)}</p>}
    </div>
  );

  return (
    <>
      <div className="space-y-2 px-3 py-2">
        <Coverage data={data} />
        {(moneyPresent || data.coverage.days > 0) && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            <div className="space-x-1.5">
              <span className="text-muted-foreground">Оплаты для ABC</span>
              <strong className="text-base font-semibold tabular-nums">{money(data.totalKopecks)}</strong>
            </div>
            <span className="text-[11px] text-muted-foreground">{data.rows.length} SKU · до вычета возвратов</span>
          </div>
        )}
        {data.rows.length > 0 && (
          <>
            <div aria-hidden className="flex h-1.5 overflow-hidden rounded-full bg-muted">
              {data.groups.map((g) => (
                <span key={g.label} className={GROUPS[g.label].bar} style={{ width: `${g.sharePct}%` }} />
              ))}
            </div>
            <div role="group" aria-label="Фильтр по группе ABC" className="flex flex-wrap gap-1.5">
              {data.groups.map((g) => (
                <button type="button" key={g.label} aria-pressed={filter === g.label}
                  disabled={!g.productCount} onClick={() => chooseFilter(g.label)}
                  className={`min-w-24 flex-1 rounded-md border px-2 py-1.5 text-left tabular-nums transition hover:bg-muted/60 disabled:opacity-60 ${
                    filter === g.label ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/40' : 'border-border/70'}`}>
                  <span className="flex flex-wrap items-center justify-between gap-1">
                    <Badge group={g.label} /><strong className="font-semibold">{pct(g.sharePct)}</strong>
                  </span>
                  <span className="mt-1 block text-[11px]">{money(g.revenueKopecks)}</span>
                  <span className="flex items-center justify-between text-[11px] text-muted-foreground">
                    {g.productCount} SKU {filter === g.label && <Check size={12} />}
                  </span>
                </button>
              ))}
            </div>
          </>
        )}
        {data.corrections.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] tabular-nums">
            <button type="button" onClick={() => chooseFilter('corrections')} disabled={correctionsOnly}
              aria-pressed={corrections}
              className={`rounded-md px-1.5 py-1 text-amber-800 hover:underline dark:text-amber-300 ${corrections ? 'bg-amber-100 dark:bg-amber-950' : ''}`}>
              Вне групп · {data.corrections.length} SKU · {money(data.correctionsKopecks)}
            </button>
            <span>С учётом корректировок · {money(data.signedKopecks)}</span>
          </div>
        )}
        <details className="text-[11px] text-muted-foreground">
          <summary className="cursor-pointer py-0.5 text-blue-700 hover:underline dark:text-blue-300">Как считаем группы</summary>
          <p className="mt-1">Берём оплаты покупателей по дате начисления в Москве до вычета возвратов. Каждый SKU в каждом магазине считаем отдельно.</p>
          <p>По каждому SKU вычитаем сторно. В ABC попадают только положительные итоги. Отрицательные показаны отдельно.</p>
          <p>Сортируем по убыванию оплат. Группа A набирает первые 80%, B — до 95%, C — остаток. Позиция на границе замыкает группу.</p>
          {moneyPresent && <p>Возвраты за период · {money(data.refundsKopecks)}</p>}
        </details>
      </div>
      {!moneyPresent && data.coverage.days === 0 ? (
        <p className="px-3 pb-3 text-muted-foreground">Нет подтверждённых начислений для расчёта ABC.</p>
      ) : !data.rows.length && !data.corrections.length ? (
        <p className="px-3 pb-3 text-muted-foreground">За загруженные дни нет SKU с положительной суммой оплат.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5 border-y border-border/60 px-3 py-2">
            {!correctionsOnly && (
              <button type="button" className={`h-8 rounded-md border px-2 text-[11px] ${
                filter === 'all' ? 'bg-muted font-medium' : 'text-blue-700 hover:bg-muted dark:text-blue-300'}`}
                aria-pressed={filter === 'all'} onClick={() => chooseFilter('all')}>
                Все группы
              </button>
            )}
            <div className="flex h-8 min-w-32 flex-1 items-center gap-1 rounded-md border border-input px-2 focus-within:ring-1 focus-within:ring-blue-500">
              <Search aria-hidden size={13} className="shrink-0 text-muted-foreground" />
              <input type="search" value={query} aria-label="Найти товар, артикул или SKU" placeholder="Товар, артикул, SKU"
                onChange={(e) => search(e.target.value)} className="min-w-0 flex-1 bg-transparent text-xs outline-none" />
              {query && <button type="button" aria-label="Очистить поиск" onClick={() => search('')}><X size={14} /></button>}
            </div>
            <span role="status" className="text-[11px] tabular-nums text-muted-foreground">
              {filter === 'all' ? '' : corrections ? 'Корректировки · ' : `${filter} · `}
              {filtered.length} SKU
            </span>
          </div>
          {!visible.length ? (
            <p className="p-3 text-muted-foreground">В этой выборке нет совпадений.</p>
          ) : compact ? (
            <ul className="divide-y divide-border/60">
              {visible.map((r) => (
                <li key={`${r.accountId}:${r.sku}`} className="space-y-1 px-3 py-2">
                  <div className="flex items-start gap-2">
                    {r.group && <Badge group={r.group} />}
                    {product(r)}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1 tabular-nums">
                    <strong className="font-medium">{money(r.revenueKopecks)}</strong>
                    {r.sharePct !== null && <span className="text-[11px] text-muted-foreground">
                      Доля {pct(r.sharePct)} · накоплено {pct(r.cumulativeSharePct)}
                    </span>}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <table className="w-full text-right tabular-nums">
              <thead className="sticky top-0 bg-muted text-[11px] text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Товар</th>
                  <th scope="col" className="px-2 py-2 font-medium">{corrections ? 'Корректировки' : 'Оплаты'}</th>
                  {!corrections && <>
                    <th scope="col" className="px-2 py-2 font-medium">Доля</th>
                    <th scope="col" className="px-3 py-2 font-medium">Накоплено</th>
                  </>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {visible.map((r) => (
                  <tr key={`${r.accountId}:${r.sku}`} className="hover:bg-muted/40">
                    <th scope="row" className="px-3 py-2 font-normal">
                      <div className="flex items-start gap-2">
                        {r.group && <Badge group={r.group} />}
                        {product(r)}
                      </div>
                    </th>
                    <td className="whitespace-nowrap px-2 py-2 font-medium">{money(r.revenueKopecks)}</td>
                    {r.sharePct !== null && <>
                      <td className="px-2 py-2 text-muted-foreground">{pct(r.sharePct)}</td>
                      <td className="px-3 py-2 text-muted-foreground">{pct(r.cumulativeSharePct)}</td>
                    </>}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {pages > 1 && (
            <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t bg-card px-3 py-1.5 text-[11px] tabular-nums">
              <span>{start + 1}–{start + visible.length} из {filtered.length}</span>
              <button type="button" disabled={!current} aria-label="Предыдущая страница"
                className="rounded-md border p-2 hover:bg-muted disabled:opacity-40" onClick={() => setPage(current - 1)}>
                <ChevronLeft size={14} />
              </button>
              <button type="button" disabled={current === pages - 1} aria-label="Следующая страница"
                className="rounded-md border p-2 hover:bg-muted disabled:opacity-40" onClick={() => setPage(current + 1)}>
                <ChevronRight size={14} />
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}

function RenderOzonAbc({ instance, onConfigChange }: BlockRenderProps) {
  const config = useMemo(() => OzonAbcBlockConfigSchema.parse(instance.config ?? {}), [instance.config]);
  const { width } = useBlockSize();
  const patchPeriod = useCallback((next: PeriodOverride | null) => {
    onConfigChange?.({ ...config, ...ozonPeriodPatch(next) });
  }, [config, onConfigChange]);
  const { period, setOverride, resetToGlobal, isOverride, ready } = useBlockPeriod({
    instanceId: instance.id, configMode: config.periodMode,
    configOverride: ozonPeriodOverride(config, '30d'), onConfigChange: patchPeriod, defaultMode: 'global',
  });
  const valid = parsePeriodValue(period, OZON_MAX_PERIOD_DAYS);
  const range = valid && resolveOzonQueryPeriod(valid.preset, valid.customFrom, valid.customTo);
  const params = range && ozonPeriodToSearchParams(range);
  if (config.accountId !== null) params?.set('accountId', config.accountId);
  const url = ready && params ? `/api/marketplaces/ozon/abc?${params}` : null;
  const request = useStockData<OzonAbcResponse>(url);
  const data = url ? request.data : undefined;
  const v = data?.values;
  useBlockValuePublisher(instance.id, {
    value: v?.value ?? null,
    aRevenue: v?.aRevenue ?? null, bRevenue: v?.bRevenue ?? null, cRevenue: v?.cRevenue ?? null,
    __labels: 'value=Группа A (SKU),aRevenue=Оплаты группы A,bRevenue=Оплаты группы B,cRevenue=Оплаты группы C',
    __money: 'aRevenue,bRevenue,cRevenue', __periodKey: formatPeriodKey(period),
    __aiContext: data?.stores.length ? [
      `ABC Ozon · ${describeOzonQueryPeriod(data.period)} · магазинов ${data.stores.length}`,
      `Дней с данными ${data.coverage.days}/${data.coverage.requested} · исключено строк ${data.coverage.rejected}`,
      data.coverage.complete
        ? `Оплаты до вычета возвратов. В группах ${money(data.totalKopecks)}, вне групп ${money(data.correctionsKopecks)}.`
        : 'Данные неполные. Не использовать группы для рекомендаций.',
    ].join('\n') : null,
  });
  return (
    <Card className="h-full min-w-0 overflow-auto text-xs">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <PeriodPicker value={period} compact collapsed maxDays={OZON_MAX_PERIOD_DAYS}
          onChange={(next) => setOverride({
            preset: next.preset, customFrom: next.customFrom ?? null, customTo: next.customTo ?? null,
          })} />
        {isOverride && (
          <button type="button" onClick={resetToGlobal} title="Вернуть период страницы"
            className="inline-flex h-8 items-center gap-1 rounded-md bg-blue-50 px-2 text-[11px] text-blue-700 hover:underline dark:bg-blue-950/50 dark:text-blue-300">
            <Lock size={11} /> Вернуть общий
          </button>
        )}
        <div className="ml-auto"><StockReload {...request} disabled={!url} /></div>
      </div>
      {!ready ? <p className="p-3 text-muted-foreground">Загрузка…</p> : !valid ? (
        <p className="p-3 text-amber-700 dark:text-amber-300">Выберите корректный период до 400 дней.</p>
      ) : !data?.stores.length ? (
        <StockNotice {...request} />
      ) : (
        <Ranking key={url} data={data} compact={width > 0 && width < 540} />
      )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = OzonAbcBlockConfigSchema.parse(config ?? {});
  const page = usePagePeriod();
  const own = ozonPeriodOverride(parsed, '30d');
  return (
    <div className="space-y-4 text-xs">
      <StockAccountSetting value={parsed.accountId} onChange={(accountId) => onChange({ ...parsed, accountId })} />
      <div className="space-y-1.5">
        <p className="font-medium">Период по дате начисления</p>
        <div className="flex flex-wrap items-center gap-2">
          <PeriodPicker value={own ?? page.value} compact collapsed maxDays={OZON_MAX_PERIOD_DAYS}
            onChange={(next) => onChange({ ...parsed, ...ozonPeriodPatch(next) })} />
          {own ? (
            <button type="button" onClick={() => onChange({ ...parsed, ...ozonPeriodPatch(null) })}
              className="rounded px-1 py-1 text-blue-700 hover:underline dark:text-blue-300">
              Вернуть период страницы
            </button>
          ) : <span className="text-[11px] text-muted-foreground">Действует период страницы</span>}
        </div>
      </div>
    </div>
  );
}

export const UnitOzonAbcBlock: BlockDef = {
  type: 'unit.ozon-abc',
  displayName: 'Ozon · ABC-анализ',
  description: 'Распределение оплат покупателей по магазину и SKU до вычета возвратов. Отрицательные корректировки показаны отдельно.',
  category: 'tables',
  icon: PieChart,
  defaultSize: { w: 8, h: 7 },
  minSize: { w: 4, h: 5 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonAbcBlockConfigSchema,
  defaultConfig: () => OzonAbcBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonAbc,
};
