// PURPOSE: Keep the private Restoremind snapshot label, expiry and edit checks consistent on both screens.
'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { emitStockChanged } from '@/lib/blocks/use-stock-changed';
import type { CatalogRefresh, SiteCommand, SitePage, SiteStatus } from '@/lib/store-inventory/contract';
import { stockFetch } from './stock-api';
import { useWarehouseData } from './warehouse-ui';

const date = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  dateStyle: 'short',
  timeStyle: 'short',
});
const numbers = new Intl.NumberFormat('ru-RU');
export const amount = (n: number | null) => (n == null ? '—' : numbers.format(n));
export const timestamp = (iso: string | null) =>
  iso && Number.isFinite(Date.parse(iso)) ? date.format(new Date(iso)) + ' МСК' : '—';
export const warningClass = 'text-amber-800 dark:text-amber-300';
export const siteEndpoint = '/api/stock/sites';
export type Envelope<T> = { ok: true; data: T };

export function useSiteSearch(query: string) {
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(query.trim().slice(0, 100)), 300);
    return () => clearTimeout(timer);
  }, [query]);
  return q;
}

// The server can invalidate an otherwise young snapshot. A tab left open also expires locally.
function expires(status?: SiteStatus) {
  return status?.generatedAt ? Date.parse(status.generatedAt) + 15 * 60_000 : 0;
}
function statusOf(value?: SitePage | SiteStatus) {
  return value && ('status' in value ? value.status : value);
}
export function canLink(status: SiteStatus) {
  return (
    status.canEdit &&
    status.configured &&
    status.enabled &&
    !status.stale &&
    expires(status) > Date.now()
  );
}
export function useSiteFeed<T extends SitePage | SiteStatus>(params: string) {
  const {
    data: response,
    loading,
    refresh,
    error,
  } = useWarehouseData<Envelope<T>>(siteEndpoint + '?' + params, true);
  const data = response?.data;
  const status = statusOf(data);
  const expiry = expires(status);
  useEffect(() => {
    const visible = () => {
      if (!document.hidden) refresh();
    };
    const poll = status?.enabled ? window.setInterval(visible, 60_000) : undefined;
    const left = expiry - Date.now();
    const deadline =
      status?.enabled && left > 0 && left <= 15 * 60_000
        ? window.setTimeout(visible, left + 1)
        : undefined;
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(deadline);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [status?.enabled, expiry, refresh]);
  const stale = !!status && (!status.enabled || status.stale || !(expiry > Date.now()));
  return {
    data,
    status,
    stale,
    loading,
    refresh,
    error: error || (!loading && !data ? 'Не удалось прочитать данные Restoremind.' : undefined),
  };
}

export function useSiteEdit() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(body: SiteCommand | CatalogRefresh, onSaved: (data: SiteStatus) => void) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await stockFetch<Envelope<SiteStatus>>(siteEndpoint, {
        method: 'POST',
        headers: { 'X-Site-Stock': '1' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        setError(res.error);
        if (res.status === 409) emitStockChanged();
      } else if (res.data?.data) {
        onSaved(res.data.data);
        emitStockChanged();
      } else setError('Не удалось подтвердить изменение. Обновите данные.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { submit, busy, error, clearError: () => setError('') };
}

export function RefreshSite({ loading, refresh }: { loading: boolean; refresh: () => void }) {
  return (
    <Button size="sm" variant="outline" disabled={loading} onClick={refresh}>
      <RefreshCw aria-hidden className={loading ? 'motion-safe:animate-spin' : ''} />
      Обновить статус
    </Button>
  );
}

export function SiteState({ status: s, stale }: { status: SiteStatus; stale: boolean }) {
  const label = !s.configured
    ? 'Нет доступа к источнику'
    : !s.enabled
      ? s.revision
        ? 'На паузе'
        : 'Не подключено'
      : !s.generatedAt
        ? 'Ожидаем данные'
        : stale
          ? 'Данные устарели'
          : s.issue
            ? 'Проверьте обновление'
            : 'Подключено';
  const color =
    s.issue || (s.enabled && stale && s.generatedAt)
      ? warningClass + ' bg-amber-500/10'
      : s.configured && s.enabled && !stale
        ? 'text-emerald-800 dark:text-emerald-300 bg-emerald-500/10'
        : 'bg-muted text-muted-foreground';
  return (
    <span role="status" className={'rounded-full px-2.5 py-1 text-xs font-medium ' + color}>
      {label}
    </span>
  );
}

export function SiteTimes({ status: s, stale }: { status: SiteStatus; stale: boolean }) {
  return (
    <div className="space-y-1 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
      {!s.configured ? (
        <p>Для этого кабинета нужно настроить доступ к Restoremind на сервере Open Finance.</p>
      ) : s.generatedAt ? (
        <p className="flex flex-wrap gap-x-4">
          <span className={stale ? warningClass : undefined}>
            {stale ? 'Последние известные остатки' : 'Остатки на'} {timestamp(s.generatedAt)}
          </span>
          {s.fetchedAt && <span>Загружено {timestamp(s.fetchedAt)}</span>}
        </p>
      ) : (
        <p>
          {s.enabled
            ? 'Первая загрузка пройдёт автоматически.'
            : 'После подключения остатки загрузятся автоматически.'}
        </p>
      )}
      {s.issue && (
        <p className={warningClass} role="alert">
          {s.issue}
          {s.attemptedAt && <> Последняя попытка · {timestamp(s.attemptedAt)}</>}
        </p>
      )}
    </div>
  );
}
