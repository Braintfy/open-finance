// PURPOSE: Use the dashboard's Ozon sync dialog from product, KPI and chart settings.
'use client';

import { useCallback, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, AlertTriangle, CheckCircle2, CloudDownload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { OzonSyncDialog } from '@/components/marketplaces/ozon-sync-dialog';
import { stageLabel } from '@/components/marketplaces/ozon-sync-stages';
import { selectOzonShop } from '@/lib/marketplaces/ozon/shop-selection';
import { useMarketplaceAccounts } from '@/lib/marketplaces/use-accounts';
import type { AccountPublic } from '@/lib/marketplaces/types';

export function OzonSyncSection({ accountId, title = 'Синхронизация' }: {
  accountId: string | null;
  title?: string;
}) {
  const { accounts, reload } = useMarketplaceAccounts({ marketplace: 'ozon' });
  const account = selectOzonShop(accounts, accountId);
  const [open, setOpen] = useState(false);
  const onCompleted = useCallback(async () => {
    window.dispatchEvent(new Event('ozon-sync-completed'));
    await reload();
  }, [reload]);
  return (
    <section className="space-y-2 rounded-lg border p-3 text-xs">
      <h4 className="font-semibold">{title}</h4>
      {!account ? <p>Выберите магазин Ozon.</p> : (
        <>
          <p className="text-muted-foreground">
            Оплаты и возвраты берём из начислений. В «Сверке Ozon» можно проверить их по отчётам реализации и балансу.
          </p>
          <SilentFailureBanner account={account} />
          <SyncSummaryGrid account={account} />
          {!account.perfConnected && (
            <Link href="/app/settings/integrations" className="block text-primary hover:underline">
              Подключить Performance API для расходов на рекламу
            </Link>
          )}
          <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
            <CloudDownload className="size-3.5" /> Синхронизировать
          </Button>
          <OzonSyncDialog accountId={account.id} open={open} onOpenChange={setOpen} defaultPreset="window"
            onCompleted={onCompleted} />
        </>
      )}
    </section>
  );
}

/**
 * Подсказка-баннер, если в последнем sync хотя бы один стейдж завершился
 * `ok=true` но `itemsProcessed=0` при `itemsTotal>0` — это silent failure
 * (Ozon вернул отчёт, но parser ничего не записал). Показывает warnings из
 * `lastSyncSummary.stages.<stage>.warnings`.
 */
function SilentFailureBanner({ account }: { account: AccountPublic }) {
  const stages = account.lastSyncSummary?.stages ?? {};
  const silentlyFailed = Object.entries(stages).filter(
    ([, s]) =>
      s.ok === true &&
      (s.itemsTotal ?? 0) > 0 &&
      (s.itemsProcessed ?? 0) === 0,
  );
  if (silentlyFailed.length === 0) return null;
  return (
    <div className="rounded border border-rose-400/60 bg-rose-50 p-2 text-[11px] dark:bg-rose-950/40">
      <div className="flex items-start gap-1.5 text-rose-800 dark:text-rose-200">
        <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
        <div className="space-y-1">
          <div className="font-medium">
            Не записаны данные · {silentlyFailed.length}
          </div>
          <ul className="space-y-0.5">
            {silentlyFailed.map(([name, s]) => (
              <li key={name} className="text-rose-700 dark:text-rose-300">
                <strong>{stageLabel(name)}</strong> · получено {s.itemsTotal} строк, записано 0.
                {s.warnings && s.warnings.length > 0 && (
                  <details className="ml-3 mt-0.5">
                    <summary className="cursor-pointer text-[10px] underline">
                      Подробнее ({s.warnings.length})
                    </summary>
                    <ul className="ml-3 mt-0.5 list-disc space-y-0.5 text-[10px]">
                      {s.warnings.slice(0, 5).map((w, i) => (
                        <li key={i} className="break-all">
                          {w}
                        </li>
                      ))}
                      {s.warnings.length > 5 && (
                        <li className="italic">
                          ... ещё {s.warnings.length - 5}
                        </li>
                      )}
                    </ul>
                  </details>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

/**
 * Компактная таблица «что записал последний sync». Для каждого стейджа из
 * lastSyncSummary показывает галочку + count записанных строк. Помогает
 * сразу увидеть «sync ok, но perfSkuStats записал 0».
 */
function SyncSummaryGrid({ account }: { account: AccountPublic }) {
  const stages = account.lastSyncSummary?.stages ?? {};
  const entries = Object.entries(stages);
  if (entries.length === 0) return null;
  return (
    <details className="rounded border border-border/40 bg-muted/10 text-[10px]">
      <summary className="cursor-pointer px-2 py-1 text-muted-foreground hover:bg-muted/30">
        Последняя загрузка · {entries.length}
      </summary>
      <div className="px-2 py-1">
        <table className="w-full">
          <thead className="text-muted-foreground">
            <tr className="border-b border-border/40">
              <th className="py-0.5 text-left font-normal">Этап</th>
              <th className="py-0.5 text-right font-normal">Записано</th>
              <th className="py-0.5 text-right font-normal">Получено</th>
              <th className="py-0.5 text-right font-normal">Статус</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(([name, s]) => {
              const processed = s.itemsProcessed ?? 0;
              const total = s.itemsTotal ?? processed;
              const silent = s.ok === true && total > 0 && processed === 0;
              return (
                <tr key={name} className="border-b border-border/20 last:border-0">
                  <td className="py-0.5">{stageLabel(name)}</td>
                  <td className="py-0.5 text-right tabular-nums">{processed}</td>
                  <td className="py-0.5 text-right tabular-nums text-muted-foreground">
                    {total}
                  </td>
                  <td className="py-0.5 text-right">
                    {silent ? (
                      <span className="inline-flex items-center gap-1 text-rose-600">
                        <AlertTriangle className="h-2.5 w-2.5" /> Пусто
                      </span>
                    ) : s.ok ? (
                      <span className="inline-flex items-center gap-1 text-emerald-600">
                        <CheckCircle2 className="h-2.5 w-2.5" /> Готово
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-rose-600">
                        <AlertCircle className="h-2.5 w-2.5" /> Ошибка
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}
