// PURPOSE: Campaign spend, current status and SKU-based ad attribution for a Moscow period.
'use client';

import { useMemo, useState } from 'react';
import { Megaphone, Search, X } from 'lucide-react';
import { z } from 'zod';
import { SettingsSection, SettingsToggleRow } from '@/components/blocks/settings';
import { isActiveCampaign, type AdReport } from '@/lib/marketplaces/ozon/ads-analytics';
import {
  AdConfigSchema, AdFrame, AdSettings, AdTable, useAdFormatting, useAdReport, type AdColumn,
} from './unit-ozon-ads-ui';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';

const ALL_CAMPAIGN_COLS = [
  'campaign', 'expense', 'orders', 'revenue', 'drr', 'state', 'type', 'budget',
  'views', 'clicks', 'cartAdds', 'ctr', 'cpc', 'cpo',
] as const;
export type CampaignColKey = (typeof ALL_CAMPAIGN_COLS)[number];
const DEFAULT_VISIBLE_COLS: CampaignColKey[] = [
  'campaign', 'expense', 'orders', 'revenue', 'drr', 'state', 'type', 'budget',
];
const LABELS: Record<CampaignColKey, string> = {
  campaign: 'Кампания', type: 'Тип', state: 'Статус', budget: 'Бюджет в день',
  expense: 'Расход', revenue: 'По рекламе', orders: 'Из рекламы, шт.', views: 'Показы',
  clicks: 'Клики', cartAdds: 'В корзину', ctr: 'CTR', cpc: 'CPC', cpo: '₽/шт.', drr: 'ДРР промо',
};

export const OzonCampaignsBlockConfigSchema = AdConfigSchema.extend({
  onlyActive: z.boolean().default(false),
  visibleCols: z.array(z.enum(ALL_CAMPAIGN_COLS)).default(DEFAULT_VISIBLE_COLS),
});
type Row = AdReport<'campaigns'>['rows'][number];

function status(row: Row) {
  if (!row.state) return null;
  const labels: Record<string, string> = {
    RUNNING: 'Активна', PAUSED: 'Пауза', FINISHED: 'Завершена', INACTIVE: 'Неактивна',
    STOPPED: 'Остановлена', DRAFT: 'Черновик', REJECTED: 'Отклонена',
    MODERATION: 'На проверке', ARCHIVED: 'В архиве',
  };
  return labels[row.state.replace(/^CAMPAIGN_STATE_/, '')] ?? 'Другой';
}

function campaignType(row: Row) {
  const objects: Record<string, string> = {
    SKU: 'Товары', ALL_SKU_PROMO: 'Все товары', SEARCH_PROMO: 'Поиск', BANNER: 'Баннер',
    VIDEO_BANNER: 'Видеобаннер', BOOSTING: 'Продвижение',
  };
  const payment = row.paymentType ?? (['SEARCH_PROMO', 'ALL_SKU_PROMO'].includes(row.advObjectType ?? '') ? 'CPO' : null);
  return [objects[row.advObjectType ?? ''] ?? row.advObjectType, payment].filter(Boolean).join(' · ') || null;
}

const title = (row: Row) => row.title || (row.campaignId ? '№ ' + row.campaignId : 'Без разбивки по кампаниям');

function RenderOzonCampaigns(props: BlockRenderProps) {
  const config = useMemo(() => OzonCampaignsBlockConfigSchema.parse(props.instance.config ?? {}), [props.instance.config]);
  const model = useAdReport('campaigns', props, config);
  const { money, pct, qty } = useAdFormatting();
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLocaleLowerCase('ru');
  const rows = (model.data?.rows ?? []).filter((r) =>
    (!config.onlyActive || isActiveCampaign(r.state)) &&
    (!query || title(r).toLocaleLowerCase('ru').includes(query) || r.campaignId?.toLocaleLowerCase('ru').includes(query)),
  );

  const cells: Record<CampaignColKey, Omit<AdColumn<Row>, 'key' | 'label'>> = {
    campaign: {
      width: 184, text: true, value: title, render: (r) => (
        <>
          <span className="line-clamp-2" title={title(r)}>{title(r)}</span>
          {r.title && r.campaignId && <span className="block text-[10px] font-normal text-muted-foreground">№ {r.campaignId}</span>}
          {!r.attributionComplete && r.attributionExpenseKopecks !== null && (
            <span className="block text-[11px] font-normal text-amber-800 dark:text-amber-300">Неполный отчёт SKU</span>
          )}
        </>
      ),
    },
    type: { width: 136, text: true, value: campaignType, render: (r) => campaignType(r) ?? '—' },
    state: {
      width: 100, text: true, value: status,
      render: (r) => <span className={isActiveCampaign(r.state) ? 'text-emerald-700 dark:text-emerald-300' : 'text-muted-foreground'}>{status(r) ?? '—'}</span>,
    },
    budget: { width: 110, value: (r) => r.dailyBudgetKopecks, render: (r) => money(r.dailyBudgetKopecks) },
    expense: {
      width: 101, value: (r) => r.expenseKopecks,
      render: (r) => (
        <>
          <span className="font-semibold text-orange-700 dark:text-orange-300">{money(r.expenseKopecks)}</span>
          {!r.expenseComplete && r.expenseKopecks !== null && (
            <span className="block text-[11px] text-amber-800 dark:text-amber-300">Частично</span>
          )}
          {r.attributionExpenseKopecks !== null && r.expenseKopecks !== r.attributionExpenseKopecks && (
            <span className="block text-[10px] text-muted-foreground">SKU {money(r.attributionExpenseKopecks)}</span>
          )}
        </>
      ),
    },
    revenue: { width: 110, value: (r) => r.ordersKopecks, render: (r) => money(r.ordersKopecks), hint: 'Сумма продаж из отчёта по рекламе SKU' },
    orders: { width: 76, value: (r) => r.orders, render: (r) => qty(r.orders) },
    views: { width: 82, value: (r) => r.views, render: (r) => qty(r.views) },
    clicks: { width: 78, value: (r) => r.clicks, render: (r) => qty(r.clicks) },
    cartAdds: { width: 94, value: (r) => r.cartAdds, render: (r) => qty(r.cartAdds) },
    ctr: { width: 82, value: (r) => r.ctrPct, render: (r) => pct(r.ctrPct), hint: 'Доля кликов от показов' },
    cpc: { width: 90, value: (r) => r.cpcKopecks, render: (r) => money(r.cpcKopecks), hint: 'Расход на клик по отчёту SKU' },
    cpo: { width: 90, value: (r) => r.cpoKopecks, render: (r) => money(r.cpoKopecks), hint: 'Расход на проданную единицу по отчёту SKU' },
    drr: { width: 80, value: (r) => r.drrPct, render: (r) => pct(r.drrPct),
      hint: 'Расход в отчёте по SKU делим на продажи из того же отчёта. При пропусках ДРР не рассчитывается.' },
  };
  const columns = ALL_CAMPAIGN_COLS.filter((key) => key === 'campaign' || config.visibleCols.includes(key))
    .map((key) => ({ key, label: LABELS[key], ...cells[key] }));
  const all = model.data?.rows.length ?? 0;
  return (
    <AdFrame model={model} controls={
      <div className="flex max-w-full flex-col gap-1">
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-2 top-2 size-3.5 text-muted-foreground" />
          <input value={filter} onChange={(e) => setFilter(e.target.value)}
            placeholder="Название или номер" aria-label="Найти кампанию по названию или номеру"
            className="h-8 w-44 max-w-full rounded-md border bg-background pl-7 pr-7 text-xs focus-visible:ring-2 focus-visible:ring-ring" />
          {filter && (
            <button type="button" aria-label="Очистить поиск" onClick={() => setFilter('')}
              className="absolute right-0 top-0 rounded-md p-2 text-muted-foreground hover:text-foreground">
              <X aria-hidden className="size-4" />
            </button>
          )}
        </div>
        {(query || config.onlyActive) && (
          <span>{config.onlyActive && 'Активные · '}{rows.length} из {all}. Итоги по всем.</span>
        )}
      </div>
    }>
      {rows.length ? (
        <AdTable label="Расход и показатели рекламных кампаний" columns={columns}
          rows={rows} rowKey={(r) => r.accountId + ':' + (r.campaignId ?? '')} resizable />
      ) : (
        <p role="status" className="m-auto px-3 py-4 text-center text-muted-foreground">
          {query ? 'Нет совпадений. Измените запрос.' : 'Активных кампаний нет. Снимите фильтр в настройках блока.'}
        </p>
      )}
    </AdFrame>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = OzonCampaignsBlockConfigSchema.parse(config);
  const cols = parsed.visibleCols;
  return (
    <div className="space-y-4">
      <AdSettings config={parsed} onChange={onChange} />
      <SettingsToggleRow label="Только активные кампании" description="Фильтр таблицы по текущему статусу. Итоги по всем кампаниям."
        checked={parsed.onlyActive} onCheckedChange={(onlyActive) => onChange({ ...parsed, onlyActive })} />
      <SettingsSection label="Столбцы">
        <div className="grid grid-cols-2 gap-1">
          {ALL_CAMPAIGN_COLS.map((key) => (
            <label key={key} className="flex items-center gap-2 rounded px-2 py-1 text-xs hover:bg-muted">
              <input type="checkbox" checked={key === 'campaign' || cols.includes(key)} disabled={key === 'campaign'}
                onChange={() => onChange({ ...parsed, visibleCols: cols.includes(key) ? cols.filter((c) => c !== key) : [...cols, key] })} />
              {LABELS[key]}
            </label>
          ))}
        </div>
      </SettingsSection>
    </div>
  );
}

export const UnitOzonCampaignsBlock: BlockDef = {
  type: 'unit.ozon-campaigns',
  displayName: 'Ozon · Кампании',
  description: 'Расход кампаний, деньги и бонусы, продажи и ДРР по рекламе товаров.',
  category: 'tables',
  icon: Megaphone,
  defaultSize: { w: 8, h: 6 },
  minSize: { w: 4, h: 4 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonCampaignsBlockConfigSchema,
  defaultConfig: () => OzonCampaignsBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonCampaigns,
};
