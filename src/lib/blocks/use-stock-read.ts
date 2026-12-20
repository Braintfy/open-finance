// PURPOSE: Keep warehouse totals and publishers on the same successful request and period.
'use client';

import { useCallback, useEffect, useReducer, useState } from 'react';
import { stockFetch } from '@/components/stock/stock-api';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import { useOzonSyncListener } from './use-ozon-sync-listener';
import { useStockChangedListener } from './use-stock-changed';

export function useStockRead<T extends { totals: object }>(url: string | null, selfId: string) {
  const [revision, fetchData] = useReducer((version: number) => version + 1, 0);
  const [result, setResult] = useState<{ url: string; revision: number; data: T | null; error: string | null } | null>(null);
  const [actionError, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    setError(null);
    fetchData();
  }, []);
  useStockChangedListener(refresh, selfId);
  useOzonSyncListener(refresh);
  useEffect(() => {
    setError(null);
    setResult(null);
    if (!url) return;
    const controller = new AbortController();
    void stockFetch<T>(url, { signal: controller.signal, cache: 'no-store' }).then((res) => {
      if (controller.signal.aborted) return;
      const data = res.ok && res.data?.totals ? res.data : null;
      const error = !res.ok ? res.error : !data ? 'Нет итогов склада' : null;
      setResult({ url, revision, data, error });
    });
    return () => controller.abort();
  }, [url, revision]);
  const active = result?.url === url && result.revision === revision ? result : null;
  const loading = Boolean(url && !active);
  useReportBlockLoading(loading);
  return { data: active?.data ?? null, loading, error: actionError ?? active?.error, setError, fetchData: refresh };
}
