// PURPOSE: Toggle server-configured, read-only Restoremind inventory access without exposing connection details.
'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ArrowRight, Loader2, LockKeyhole, Pause, Plug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  amount,
  RefreshSite,
  SiteState,
  SiteTimes,
  useSiteEdit,
  useSiteFeed,
} from '@/components/stock/site-feed';
import type { SiteStatus } from '@/lib/store-inventory/contract';

export function SiteStock() {
  const { status, loading, refresh, stale, error } = useSiteFeed<SiteStatus>('view=status');
  const { submit, busy, error: problem, clearError } = useSiteEdit();
  const [notice, setNotice] = useState<Pick<SiteStatus, 'revision' | 'enabled'> | null>(null);
  function toggle() {
    if (!status?.canEdit || !status.configured || loading || busy) return;
    setNotice(null);
    void submit(
      {
        action: status.enabled ? 'pause' : 'connect',
        scope: status.scope,
        revision: status.revision,
      },
      ({ revision, enabled }) => setNotice({ revision, enabled }),
    );
  }
  return (
    <section
      id="restoremind"
      aria-labelledby="restoremind-title"
      className="scroll-mt-4 space-y-3 rounded-xl border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="restoremind-title" className="text-base font-semibold">
          Restoremind
        </h2>
        <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs">
          <LockKeyhole aria-hidden className="size-3.5" /> Только чтение
        </span>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        Open Finance получает остатки и резервы сайта
        {status && <> каждые {status.refreshMinutes} мин</>}. Привязки хранятся в Open Finance.
        Остатки на сайте и в Ozon остаются без изменений.
      </p>
      {status && (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <SiteState status={status} stale={stale} />
            {status.generatedAt && (
              <span className="text-xs tabular-nums">
                Получено групп · {amount(status.poolCount)}
              </span>
            )}
          </div>
          <SiteTimes status={status} stale={stale} />
          {!status.canEdit && (
            <p className="text-xs text-muted-foreground">
              Управлять подключением может владелец или администратор.
            </p>
          )}
        </>
      )}
      {(problem || error) && (
        <p className="text-xs text-destructive [overflow-wrap:anywhere]" role="alert">
          {problem || error}
        </p>
      )}
      {notice &&
        !error &&
        notice.revision === status?.revision &&
        notice.enabled === status.enabled && (
          <p className="text-xs" role="status">
            {notice.enabled
              ? 'Подключено. Остатки загрузятся при ближайшем обновлении.'
              : 'Загрузка приостановлена. Сохранённые остатки и привязки доступны на складе.'}
          </p>
        )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
        <Link
          href="/app/warehouse?tab=sites"
          className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
        >
          Остатки сайтов <ArrowRight className="size-3.5" aria-hidden />
        </Link>
        <div className="flex flex-wrap gap-2">
          <RefreshSite
            loading={loading || busy}
            refresh={() => {
              setNotice(null);
              clearError();
              refresh();
            }}
          />
          {status?.configured && status.canEdit && (
            <Button
              size="sm"
              variant={status.enabled ? 'outline' : 'default'}
              disabled={busy || loading}
              onClick={toggle}
            >
              {busy ? (
                <Loader2 aria-hidden className="motion-safe:animate-spin" />
              ) : status.enabled ? (
                <Pause aria-hidden />
              ) : (
                <Plug aria-hidden />
              )}
              {status.enabled ? 'Приостановить' : 'Подключить'}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
