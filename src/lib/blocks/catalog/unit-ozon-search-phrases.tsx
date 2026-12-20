// PURPOSE: Show saved search phrase statistics with totals over the full period.
'use client';

import { useMemo } from 'react';
import { Search } from 'lucide-react';
import { z } from 'zod';
import type { AdReport } from '@/lib/marketplaces/ozon/ads-analytics';
import {
  AdConfigSchema, AdFrame, AdSettings, AdTable, useAdFormatting, useAdReport, type AdColumn,
} from './unit-ozon-ads-ui';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';

export const OzonSearchPhrasesBlockConfigSchema = AdConfigSchema.extend({
  limit: z.number().int().min(10).max(500).default(100),
});
type Row = AdReport<'search-phrases'>['rows'][number];

function RenderOzonSearchPhrases(props: BlockRenderProps) {
  const config = useMemo(() => OzonSearchPhrasesBlockConfigSchema.parse(props.instance.config ?? {}), [props.instance.config]);
  const model = useAdReport('search-phrases', props, config);
  const { pct, qty } = useAdFormatting();
  const columns: AdColumn<Row>[] = [
    { key: 'phrase', label: 'Запрос', width: 188, text: true, value: (r) => r.phrase, render: (r) => r.phrase || 'Без фразы' },
    { key: 'views', label: 'Показы', width: 90, value: (r) => r.views, render: (r) => qty(r.views) },
    { key: 'clicks', label: 'Клики', width: 80, value: (r) => r.clicks, render: (r) => qty(r.clicks) },
    { key: 'ctr', label: 'CTR', width: 80, value: (r) => r.ctrPct, render: (r) => pct(r.ctrPct), hint: 'Доля кликов от показов' },
  ];
  return (
    <AdFrame model={model}>
      <AdTable label="Поисковые запросы из рекламного отчёта" columns={columns}
        rows={model.data?.rows ?? []} rowKey={(r) => r.accountId + ':' + r.phrase} />
    </AdFrame>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  return (
    <div className="space-y-4">
      <AdSettings config={OzonSearchPhrasesBlockConfigSchema.parse(config)} onChange={onChange} min={10} />
    </div>
  );
}

export const UnitOzonSearchPhrasesBlock: BlockDef = {
  type: 'unit.ozon-search-phrases',
  displayName: 'Ozon · Поисковые фразы',
  description: 'Клики, показы и CTR по поисковым запросам из отчёта Performance.',
  category: 'tables',
  icon: Search,
  defaultSize: { w: 8, h: 6 },
  minSize: { w: 4, h: 4 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonSearchPhrasesBlockConfigSchema,
  defaultConfig: () => OzonSearchPhrasesBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonSearchPhrases,
};
