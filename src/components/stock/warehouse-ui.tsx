// PURPOSE: Shared date, amount and refresh handling for the warehouse tabs.
'use client';

import { useCallback, useEffect, useState } from 'react';
import { LoaderCircle, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useStockChangedListener } from '@/lib/blocks/use-stock-changed';
import { useOzonSyncListener } from '@/lib/blocks/use-ozon-sync-listener';
import { stockFetch, formatMoney } from './stock-api';

export const priceText = (n: number | null | undefined) => n == null ? '—' : formatMoney(n, true) + ' ₽';
export const dayText = (day: string | null | undefined) => day ? day.split('-').reverse().join('.') : '—';
export const fieldClass = 'h-9 min-w-0 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring';
export const panelClass = 'overflow-hidden rounded-xl border bg-card';

export function useWarehouseData<T>(url: string, retainWhileLoading = false, retainOnError = false) {
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const [state, setState] = useState<{ url: string; data?: T; error?: string; version: number }>();
  useStockChangedListener(refresh);
  useOzonSyncListener(refresh);
  useEffect(() => {
    const controller = new AbortController();
    void stockFetch<T>(url, { cache: 'no-store', signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) return;
      if (res.ok) setState({ url, data: res.data, version });
      else setState(old => ({
        url, error: res.error, version,
        data: retainOnError && old?.url === url && (!res.status || res.status >= 500) ? old.data : undefined,
      }));
    });
    return () => controller.abort();
  }, [url, version, retainOnError]);
  const active = state?.url === url || retainWhileLoading ? state : null;
  return { data: active?.data, loading: !active || active.url !== url || active.version !== version, refresh, error: active?.error };
}

export function Reading({ error, refresh }: { error?: string; refresh: () => void }) {
  return <div className={panelClass + ' flex flex-wrap items-center justify-center gap-3 p-8 text-sm'} role="status">
    {error ? <><span className="text-destructive">{error}</span>
      <Button variant="outline" size="sm" onClick={refresh}><RotateCw />Повторить</Button></> :
      <><LoaderCircle className="size-4 animate-spin" />Загружаем склад…</>}
  </div>;
}
