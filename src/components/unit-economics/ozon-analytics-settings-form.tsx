// PURPOSE: Configure Ozon product columns, forecasts, period inheritance and store synchronization.
'use client';

import { Pin } from 'lucide-react';
import { PeriodPicker } from '@/components/blocks/period-picker';
import { SettingsSection, SettingsSegmented, SettingsToggleRow } from '@/components/blocks/settings';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { Switch } from '@/components/ui/switch';
import { useEffectivePeriod } from '@/lib/blocks/page-period-context';
import { ozonPeriodOverride, ozonPeriodPatch } from '@/lib/blocks/analytics-period';
import {
  DEFAULT_VISIBLE_COLUMNS, type OzonAnalyticsBlockConfig, type TableColumnKey,
} from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { COLUMN_DEFS } from './ozon-analytics-table';
import { ANALYTICS_FILTERS } from './ozon-analytics-filters';
import { OzonSyncSection } from './ozon-sync-section';

const COLUMN_GROUPS: Array<{ title: string; keys: TableColumnKey[] }> = [
  { title: 'Товар', keys: ['name', 'article', 'sku'] },
  { title: 'Оплаты и возвраты', keys: [
    'revenueRub', 'soldUnits', 'priceRub', 'refundsRub', 'returnedUnits', 'afterRefundsRub', 'salesPerDay', 'salesShare',
  ] },
  { title: 'Цена и себестоимость', keys: ['sellerPriceRub', 'costRub', 'costOfSalesRub', 'marginRub'] },
  { title: 'Отправления', keys: [
    'delivered', 'deliveredFbo', 'deliveredFbs', 'qtyDelivered', 'cancelled', 'returned', 'returnPct', 'buyoutPct',
  ] },
  { title: 'Реклама', keys: [
    'adsRub', 'adsCpcRub', 'adsCpoAllocRub', 'drrPct', 'views', 'clicks', 'ctr', 'cartAdds', 'cpc', 'cpm',
  ] },
  { title: 'Запас', keys: ['stock', 'stockFbo', 'stockFbs', 'daysOfStock'] },
];

export function OzonAnalyticsSettingsForm({ value, onChange }: {
  value: OzonAnalyticsBlockConfig;
  onChange: (next: OzonAnalyticsBlockConfig) => void;
}) {
  const local = ozonPeriodOverride(value, '30d');
  const { value: period } = useEffectivePeriod('ozon-product-settings', local);

  function toggleColumn(key: TableColumnKey, on: boolean) {
    const visibleColumns = on ? [...value.visibleColumns, key] : value.visibleColumns.filter((k) => k !== key);
    if (!visibleColumns.length) return;
    const pinnedColumns = value.pinnedColumns.filter((k) => visibleColumns.includes(k));
    onChange({ ...value, visibleColumns, pinnedColumns });
  }
  function togglePin(key: TableColumnKey) {
    const pinnedColumns = value.pinnedColumns.includes(key)
      ? value.pinnedColumns.filter((k) => k !== key) : [...value.pinnedColumns, key];
    onChange({ ...value, pinnedColumns });
  }

  return (
    <div className="space-y-4">
      <OzonAccountSelector value={value.accountId} onChange={(accountId) => onChange({ ...value, accountId })} />
      <SettingsSection label="Период" hint={local ? 'Свой период' : 'Период страницы'}>
        <div className="flex flex-wrap items-center gap-2">
          <PeriodPicker compact collapsed maxDays={400} value={period}
            onChange={(next) => onChange({ ...value, ...ozonPeriodPatch(next) })} />
          {local && (
            <button type="button" className="rounded py-1 text-xs text-primary hover:underline"
              onClick={() => onChange({ ...value, ...ozonPeriodPatch(null) })}>
              Вернуть период страницы
            </button>
          )}
        </div>
      </SettingsSection>
      <SettingsSection label="Начальный фильтр">
        <SettingsSegmented cols={2} value={value.defaultFilter}
          options={ANALYTICS_FILTERS.map((f) => ({ value: f.id, label: f.label, hint: f.hint }))}
          onChange={(defaultFilter) => onChange({ ...value, defaultFilter })} />
      </SettingsSection>
      <SettingsSection label="Колонки" hint={'Видно ' + value.visibleColumns.length + ' из ' + COLUMN_DEFS.length}>
        <div className="space-y-1.5" id="visible-columns-section">
          <p className="text-xs text-muted-foreground">
            Закреплённые колонки идут первыми. На узком экране часть из них прокручивается вместе с таблицей.
          </p>
          {COLUMN_GROUPS.map(({ title, keys }) => (
            <details key={title} className="rounded-md border border-border/70">
              <summary className="cursor-pointer rounded px-2.5 py-2 text-xs font-medium hover:bg-muted">
                {title}
                <span className="ml-2 text-muted-foreground">
                  {keys.filter((k) => value.visibleColumns.includes(k)).length} / {keys.length}
                </span>
              </summary>
              {keys.map((key) => {
                const col = COLUMN_DEFS.find((c) => c.key === key)!;
                const enabled = value.visibleColumns.includes(key);
                const pinned = value.pinnedColumns.includes(key);
                const last = enabled && value.visibleColumns.length === 1;
                return (
                  <div key={key} className="flex items-center gap-1.5 border-t border-border/50 px-2.5 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium">{col.label}</p>
                      <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{col.hint}</p>
                      {last && <p className="text-[11px] text-muted-foreground">Нужна хотя бы одна колонка.</p>}
                    </div>
                    {enabled && (
                      <button type="button" aria-label={'Закрепить «' + col.label + '»'} aria-pressed={pinned}
                        title={pinned ? 'Открепить' : 'Закрепить слева'} onClick={() => togglePin(key)}
                        className="shrink-0 rounded p-1.5 text-muted-foreground hover:bg-muted aria-pressed:bg-primary/10 aria-pressed:text-primary">
                        <Pin aria-hidden className="size-3.5" />
                      </button>
                    )}
                    <Switch aria-label={col.label} checked={enabled} disabled={last}
                      onCheckedChange={(on) => toggleColumn(key, on)} />
                  </div>
                );
              })}
            </details>
          ))}
          <button type="button" className="py-1 text-xs text-primary hover:underline"
            onClick={() => onChange({ ...value, visibleColumns: [...DEFAULT_VISIBLE_COLUMNS], pinnedColumns: ['name'] })}>
            Восстановить исходные колонки
          </button>
        </div>
      </SettingsSection>
      <SettingsSection label="Вид таблицы">
        <div className="space-y-1.5">
          <SettingsToggleRow label="Фото товара" checked={value.showProductImage}
            onCheckedChange={(showProductImage) => onChange({ ...value, showProductImage })} />
          <SettingsToggleRow label="Итоги по видимым строкам" checked={value.showTotalsRow}
            description="В таблице и в файле XLSX. Фильтр не меняет сводку магазина."
            onCheckedChange={(showTotalsRow) => onChange({ ...value, showTotalsRow })} />
          <SettingsToggleRow label="Подсветка ДРР" checked={value.showDrrColor}
            description="До 10 % зелёный, от 20 % оранжевый, от 50 % красный."
            onCheckedChange={(showDrrColor) => onChange({ ...value, showDrrColor })} />
          <SettingsToggleRow label="Подсветка запаса" checked={value.showStockColor}
            description="Меньше 7 дней красный, меньше 14 оранжевый, от 30 зелёный."
            onCheckedChange={(showStockColor) => onChange({ ...value, showStockColor })} />
          <SettingsToggleRow label="Прогноз запаса от Ozon" checked={value.useOzonTurnover}
            description="Если прогноза нет, используем заказы за выбранный период, затем за последние 30 дней."
            onCheckedChange={(useOzonTurnover) => onChange({ ...value, useOzonTurnover })} />
        </div>
      </SettingsSection>
      <OzonSyncSection accountId={value.accountId} title="Синхронизация данных" />
    </div>
  );
}
