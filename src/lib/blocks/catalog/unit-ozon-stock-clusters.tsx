// PURPOSE: Ozon catalog inventory by warehouse type and request controls for stock views.

'use client';

import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, Warehouse } from 'lucide-react';
import Link from 'next/link';
import { z } from 'zod';
import { Card } from '@/components/ui/card';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import { useOzonSyncListener } from '@/lib/blocks/use-ozon-sync-listener';
import { useBlockValuePublisher } from '@/lib/blocks/values';
import { isStale, moscowTime, storeLabel } from '@/lib/marketplaces/ozon/stock-analytics';
import type { OzonStockClustersResponse } from '@/app/api/marketplaces/ozon/stock-clusters/route';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';

export const OzonStockClustersBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
});

export type OzonStockClustersBlockConfig = z.infer<typeof OzonStockClustersBlockConfigSchema>;

export function useStockData<T extends { ok: true }>(url: string | null) {
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: ['ozon-stock', url],
    enabled: Boolean(url),
    retry: false,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }) => {
      const res = await fetch(url!, { signal, cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const body: T = await res.json();
      if (!body.ok) throw new Error('Invalid response');
      return body;
    },
  });
  const reload = useCallback(() => {
    if (url) void refetch();
  }, [url, refetch]);
  useReportBlockLoading(isFetching);
  useOzonSyncListener(reload);
  // A failed refresh keeps prior data in React Query. Never publish it as current.
  return { data: error ? undefined : data, error, loading: isFetching, reload };
}

export function StockReload({ loading, reload, disabled = false }: {
  loading: boolean; reload: () => void; disabled?: boolean;
}) {
  return (
    <button
      type="button" onClick={reload} disabled={disabled || loading}
      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border/70 text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
      aria-label="Обновить данные блока" title="Заново прочитать данные из базы"
    >
      <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
    </button>
  );
}

export function StockNotice({ error, loading, reload, message }: {
  error: Error | null; loading: boolean; reload: () => void; message?: string;
}) {
  return (
    <div role="status" className="flex min-h-20 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground">
      {loading ? 'Загрузка…' : error ? (
        <>
          <span>{error.message === '400' ? 'Проверьте магазин и период в настройках блока.' : 'Не удалось загрузить данные Ozon.'}</span>
          <button type="button" className="rounded px-2 py-1 text-blue-700 hover:underline dark:text-blue-300" onClick={reload}>
            Повторить
          </button>
        </>
      ) : (
        <>
          {message ?? 'Выберите доступный магазин в настройках блока.'}
          <Link href="/app/settings/integrations" className="text-blue-700 hover:underline dark:text-blue-300">
            Проверить интеграции
          </Link>
        </>
      )}
    </div>
  );
}

export function StockAccountSetting({ value, onChange }: {
  value: string | null; onChange: (id: string | null) => void;
}) {
  return (
    <div className="space-y-1">
      <OzonAccountSelector aggregate value={value} onChange={onChange} />
      <p className="text-[11px] text-muted-foreground">Без выбора учитываются все активные магазины Ozon.</p>
    </div>
  );
}

function RenderOzonStockClusters({ instance }: BlockRenderProps) {
  const config = useMemo(() => OzonStockClustersBlockConfigSchema.parse(instance.config ?? {}), [instance.config]);
  const params = new URLSearchParams();
  if (config.accountId !== null) params.set('accountId', config.accountId);
  const request = useStockData<OzonStockClustersResponse>(`/api/marketplaces/ozon/stock-clusters?${params}`);
  const { data } = request;
  const total = data?.totalStock ?? null;
  useBlockValuePublisher(instance.id, {
    value: total, totalStock: total,
    rowsCount: total === null ? null : data?.rows.length ?? null,
    label: instance.appearance?.title ?? 'Ozon · Остатки по типу склада',
    __labels: 'value=В наличии (шт),totalStock=В наличии (шт),rowsCount=Типов склада с остатком',
  });
  const stale = data && (data.storesWithoutSync > 0 || isStale(data.oldestSync, new Date()));
  return (
    <Card className="h-full min-w-0 overflow-auto text-xs">
      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{data ? storeLabel(data.stores) : 'Остатки по типу склада'}</div>
          <div className="text-[11px] text-muted-foreground">В наличии по карточкам товаров · шт.</div>
        </div>
        {total !== null && <strong className="text-lg font-semibold tabular-nums">{total.toLocaleString('ru-RU')}</strong>}
        <StockReload {...request} />
      </div>
      {!data?.stores.length || total === null ? (
        <StockNotice {...request} message={data?.stores.length ? 'В карточках нет данных об остатках. Обновите остатки товаров.' : undefined} />
      ) : (
        <>
          <div className="space-y-1 px-3 py-2 text-[11px] text-muted-foreground">
            <div className={stale ? 'text-amber-700 dark:text-amber-300' : ''}>
              {data.oldestSync ? (
                <>Загрузка остатков · {moscowTime(data.oldestSync)}
                  {data.latestSync !== data.oldestSync && ` – ${moscowTime(data.latestSync)}`} МСК
                  {isStale(data.oldestSync, new Date()) && ' · старше суток'}</>
              ) : 'Время загрузки остатков неизвестно'}
            </div>
            {data.storesWithoutSync > 0 && data.oldestSync && <p>Магазинов без даты загрузки · {data.storesWithoutSync}</p>}
            {(data.availableProducts < data.productCount || data.invalidEntries > 0) && (
              <p className="text-amber-700 dark:text-amber-300">
                Карточек с остатками · {data.availableProducts} из {data.productCount}
                {data.invalidEntries > 0 && ` · пропущено строк с ошибками — ${data.invalidEntries}`}
              </p>
            )}
          </div>
          {data.rows.length ? (
            <table className="w-full text-left tabular-nums">
              <thead className="sticky top-0 bg-muted text-[11px] text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Тип склада</th>
                  <th className="px-1 py-2 text-right font-medium">Шт.</th>
                  <th className="px-1 py-2 text-right font-medium">Карточки</th>
                  <th className="px-3 py-2 text-right font-medium">Доля</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.rows.map((r) => (
                  <tr key={r.type} className="hover:bg-muted/40">
                    <th scope="row" className="max-w-56 break-words px-3 py-2 font-medium">
                      {r.cluster}
                      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted">
                        <div className="h-full rounded-full bg-blue-500/75" style={{ width: `${r.sharePct}%` }} />
                      </div>
                    </th>
                    <td className="px-1 py-2 text-right font-medium">{r.stock.toLocaleString('ru-RU')}</td>
                    <td className="px-1 py-2 text-right">{r.productCount.toLocaleString('ru-RU')}</td>
                    <td className="px-3 py-2 text-right text-muted-foreground">{r.sharePct.toLocaleString('ru-RU', { maximumFractionDigits: 1 })}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="px-3 py-2 text-muted-foreground">По загруженным карточкам товаров в наличии нет.</p>
          )}
        </>
      )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = OzonStockClustersBlockConfigSchema.parse(config ?? {});
  return <StockAccountSetting value={parsed.accountId} onChange={(accountId) => onChange({ ...parsed, accountId })} />;
}

export const UnitOzonStockClustersBlock: BlockDef = {
  type: 'unit.ozon-stock-clusters',
  displayName: 'Ozon · Остатки по типу склада',
  description: 'Количество товаров в наличии по типу склада и доля каждого типа по данным карточек Ozon.',
  category: 'tables',
  icon: Warehouse,
  defaultSize: { w: 6, h: 5 },
  minSize: { w: 4, h: 3 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonStockClustersBlockConfigSchema,
  defaultConfig: () => OzonStockClustersBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonStockClusters,
};
