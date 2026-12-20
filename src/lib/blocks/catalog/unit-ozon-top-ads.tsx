// PURPOSE: Compare SKU advertising attribution with all buyer payments for the same item.
'use client';

import { useMemo } from 'react';
import { Megaphone } from 'lucide-react';
import { z } from 'zod';
import type { AdReport } from '@/lib/marketplaces/ozon/ads-analytics';
import {
  AdConfigSchema, AdFrame, AdSettings, AdTable, useAdFormatting, useAdReport, type AdColumn,
} from './unit-ozon-ads-ui';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';

export const OzonTopAdsBlockConfigSchema = AdConfigSchema.extend({
  limit: z.number().int().min(5).max(500).default(50),
});
export type OzonTopAdsBlockConfig = z.infer<typeof OzonTopAdsBlockConfigSchema>;
type Row = AdReport<'top-ads'>['rows'][number];

function RenderOzonTopAds(props: BlockRenderProps) {
  const config = useMemo(() => OzonTopAdsBlockConfigSchema.parse(props.instance.config ?? {}), [props.instance.config]);
  const model = useAdReport('top-ads', props, config);
  const { money, pct, qty } = useAdFormatting();
  const columns: AdColumn<Row>[] = [
    {
      key: 'product', label: 'Товар', width: 210, text: true, value: (r) => r.name || r.sku,
      render: (r) => (
        <>
          <span className="line-clamp-2" title={r.name || undefined}>{r.name || r.article || 'SKU ' + r.sku}</span>
          <span className="block text-[10px] font-normal text-muted-foreground">
            {r.name && r.article && r.article + ' · '}{(r.name || r.article) && 'SKU ' + r.sku}
          </span>
        </>
      ),
    },
    {
      key: 'expense', label: 'Расход', width: 104, value: (r) => r.expenseKopecks,
      render: (r) => <span className="font-semibold text-orange-700 dark:text-orange-300">{money(r.expenseKopecks)}</span>,
    },
    { key: 'drr', label: 'ДРР промо', width: 96, value: (r) => r.drrPct, render: (r) => pct(r.drrPct), hint: 'Расход по SKU / сумма продаж по рекламе' },
    { key: 'orders', label: 'Из рекламы, шт.', width: 100, value: (r) => r.orders, render: (r) => qty(r.orders) },
    {
      key: 'ordered', label: 'По рекламе', width: 116, value: (r) => r.ordersKopecks,
      render: (r) => money(r.ordersKopecks), hint: 'Сумма продаж по данным Ozon Performance',
    },
    {
      key: 'buyer', label: 'Все оплаты', width: 116, value: (r) => r.buyerKopecks,
      render: (r) => <span className="text-emerald-700 dark:text-emerald-300">{money(r.buyerKopecks)}</span>,
      hint: 'Оплаты покупателей до возвратов по всем продажам SKU из начислений Ozon',
    },
    { key: 'views', label: 'Показы', width: 90, value: (r) => r.views, render: (r) => qty(r.views) },
    { key: 'clicks', label: 'Клики', width: 80, value: (r) => r.clicks, render: (r) => qty(r.clicks) },
    { key: 'ctr', label: 'CTR', width: 80, value: (r) => r.ctrPct, render: (r) => pct(r.ctrPct), hint: 'Доля кликов от показов' },
    { key: 'cpc', label: 'CPC', width: 86, value: (r) => r.cpcKopecks, render: (r) => money(r.cpcKopecks), hint: 'Расход на клик' },
    { key: 'cpo', label: '₽/шт.', width: 90, value: (r) => r.cpoKopecks, render: (r) => money(r.cpoKopecks), hint: 'Расход на проданную единицу' },
  ];
  return (
    <AdFrame model={model}>
      <AdTable label="Товары с наибольшим рекламным расходом" columns={columns}
        rows={model.data?.rows ?? []} rowKey={(r) => r.accountId + ':' + r.sku} />
    </AdFrame>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  return (
    <div className="space-y-4">
      <AdSettings config={OzonTopAdsBlockConfigSchema.parse(config)} onChange={onChange} min={5} />
    </div>
  );
}

export const UnitOzonTopAdsBlock: BlockDef = {
  type: 'unit.ozon-top-ads',
  displayName: 'Ozon · Топ рекламы',
  description: 'Расход, продажи по рекламе и фактические оплаты по каждому товару. Итоги по всем SKU.',
  category: 'tables',
  icon: Megaphone,
  defaultSize: { w: 8, h: 6 },
  minSize: { w: 4, h: 4 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonTopAdsBlockConfigSchema,
  defaultConfig: () => OzonTopAdsBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonTopAds,
};
