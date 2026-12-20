// PURPOSE: Keep linked data and My Store imports on the source dashboards' scoped Moscow periods.
'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SourcePage } from '@/components/blocks/settings/types';
import { usePagePeriod } from './page-period-context';
import { dashboardPeriodSearch, OZON_MAX_PERIOD_DAYS, pagePeriodKey, readStoredPeriod, storedSourcePeriods } from './analytics-period';
import { OZON_DASHBOARD } from './analytics-layout';
import { useCashflowRevision } from './use-cashflow-revision';
import { usePageSource } from './page-source-context';
import { useStockChangedListener } from './use-stock-changed';
import { useOzonSyncListener } from './use-ozon-sync-listener';

const EMPTY: SourcePage[] = [];

// Board layouts are shared. Their links to regular pages follow the currently active workspace.
export const BoardSourcePrefix = createContext<string | null>(null);

export function useDashboardSearch(enabled = true) {
  const { scope, value, pageKey, ready } = usePagePeriod();
  const ownPrefix = scope.slice(0, scope.lastIndexOf(':') + 1);
  const prefix = useContext(BoardSourcePrefix) ?? ownPrefix;
  const ozonKey = pagePeriodKey(prefix + OZON_DASHBOARD);
  const homeKey = pagePeriodKey(prefix + 'dashboard');
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!enabled || !prefix) return;
    const changed = (e: StorageEvent) => {
      if (e.key === null || e.key === 'page:cashflow:source:v1' || (e.key.endsWith(':period:v2') &&
        (e.key.startsWith('page:' + prefix) || e.key.startsWith('page:' + ownPrefix)))) refresh();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [enabled, ownPrefix, prefix]);

  const extra = useMemo(() => {
    if (!enabled || !prefix || typeof window === 'undefined') return;
    void revision;
    try {
      const all = storedSourcePeriods(window.localStorage, prefix, OZON_DASHBOARD);
      if (ownPrefix && ownPrefix !== prefix) {
        const shared = storedSourcePeriods(window.localStorage, ownPrefix, OZON_DASHBOARD);
        for (const [key, period] of shared.pages) if (key.startsWith('board-')) all.pages.set(key, period);
        all.partial ||= shared.partial;
      }
      if (ready && pageKey && pageKey !== OZON_DASHBOARD && pageKey !== 'dashboard') {
        all.pages.set(pageKey, value);
      }
      return all;
    } catch {
      return { pages: new Map(), partial: true };
    }
  }, [enabled, ownPrefix, prefix, revision, ready, pageKey, value]);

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
  const { scope, ready, pageKey } = usePagePeriod();
  const { value: source } = usePageSource();
  const activePrefix = useContext(BoardSourcePrefix);
  const revision = useCashflowRevision();
  const enabled = open && ready;
  const params = new URLSearchParams(useDashboardSearch(enabled));
  if (pageKey) params.set('cashPage', pageKey);
  if (enabled && typeof window !== 'undefined') {
    try {
      const saved = localStorage.getItem('page:cashflow:source:v1');
      const filter = pageKey === 'cashflow' ? source : saved && JSON.parse(saved)?.source;
      if (typeof filter === 'string' && filter) params.set('cashSource', filter);
    } catch { /* Storage may be blocked. */ }
  }
  const search = '?' + params;
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ['block-sources', scope, activePrefix, search, revision],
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
  useStockChangedListener(refresh);
  return { pages: enabled && !isFetching && !isError && data ? data : EMPTY, loading: isFetching };
}
