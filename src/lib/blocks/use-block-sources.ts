// PURPOSE: Keep linked data and My Store imports on the source dashboards' scoped Moscow periods.
'use client';

import { useCallback, useEffect, useMemo, useReducer } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SourcePage } from '@/components/blocks/settings/types';
import { usePagePeriod } from './page-period-context';
import { dashboardPeriodSearch, OZON_MAX_PERIOD_DAYS, pagePeriodKey, readStoredPeriod, storedSourcePeriods } from './analytics-period';
import { OZON_DASHBOARD } from './analytics-layout';
import { useOzonSyncListener } from './use-ozon-sync-listener';

const EMPTY: SourcePage[] = [];

export function useDashboardSearch(enabled = true) {
  const { scope, value, pageKey, ready } = usePagePeriod();
  const prefix = scope.slice(0, scope.lastIndexOf(':') + 1);
  const ozonKey = pagePeriodKey(prefix + OZON_DASHBOARD);
  const homeKey = pagePeriodKey(prefix + 'dashboard');
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!enabled || !prefix) return;
    const changed = (e: StorageEvent) => {
      if (e.key === null || (e.key.startsWith('page:' + prefix) && e.key.endsWith(':period:v2'))) refresh();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [enabled, prefix]);

  const extra = useMemo(() => {
    if (!enabled || !prefix || typeof window === 'undefined') return;
    void revision;
    try {
      const all = storedSourcePeriods(window.localStorage, prefix, OZON_DASHBOARD);
      if (ready && pageKey && pageKey !== OZON_DASHBOARD && pageKey !== 'dashboard') {
        all.pages.set(pageKey, value);
      }
      return all;
    } catch {
      return { pages: new Map(), partial: true };
    }
  }, [enabled, prefix, revision, ready, pageKey, value]);

  // A My Store import may run on the first mount, before the page provider has hydrated.
  if (!enabled || typeof window === 'undefined') return '';
  function stored(key: string) {
    if (!prefix) return null;
    try {
      // Never inherit the dates of another tenant from an unscoped legacy key.
      return readStoredPeriod(window.localStorage, key, key, OZON_MAX_PERIOD_DAYS);
    } catch {
      return null;
    }
  }
  return dashboardPeriodSearch(
    ready && pageKey === OZON_DASHBOARD ? value : stored(ozonKey),
    ready && pageKey === 'dashboard' ? value : stored(homeKey),
    extra,
  );
}

export function useBlockSources(open: boolean) {
  const { scope, ready } = usePagePeriod();
  const enabled = open && ready;
  const search = useDashboardSearch(enabled);
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ['block-sources', scope, search],
    enabled, retry: false, refetchOnWindowFocus: false, staleTime: 0, gcTime: 30_000,
    queryFn: async ({ signal }) => {
      const res = await fetch('/api/blocks/sources' + search, { signal, cache: 'no-store' });
      if (!res.ok) throw new Error('Не удалось получить список источников');
      const json = await res.json();
      if (!json.ok || !Array.isArray(json.pages)) throw new Error('Не удалось получить данные');
      return json.pages as SourcePage[];
    },
  });
  const refresh = useCallback(() => { if (enabled) void refetch(); }, [enabled, refetch]);
  useOzonSyncListener(refresh);
  return { pages: enabled && !isFetching && !isError && data ? data : EMPTY, loading: isFetching };
}
