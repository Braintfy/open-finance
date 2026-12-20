// PURPOSE: Селектор Ozon-аккаунта для SettingsForm любого блока.
// Использует useMarketplaceAccounts({ marketplace: 'ozon' }), показывает
// статус подключения и Performance API в подписи. Если у пользователя
// нет ни одного Ozon-аккаунта — рендерит CTA с ссылкой на /app/settings/integrations.

'use client';

import { selectOzonShop } from '@/lib/marketplaces/ozon/shop-selection';

import Link from 'next/link';
import { useId } from 'react';
import { Label } from '@/components/ui/label';
import { useMarketplaceAccounts } from '@/lib/marketplaces/use-accounts';

export type OzonAccountSelectorProps = {
  /** Выбранный accountId (или null/undefined). */
  value: string | null | undefined;
  onChange: (accountId: string | null) => void;
  /** Подпись поля (default "Магазин Ozon"). */
  label?: string;
  /** Show подсказку о статусе Performance API. */
  showPerfStatus?: boolean;
  aggregate?: boolean;
};

export function OzonAccountSelector({
  value,
  onChange,
  label = 'Магазин Ozon',
  showPerfStatus = false,
  aggregate = false,
}: OzonAccountSelectorProps) {
  const id = useId();
  const { accounts, loading, error, reload } = useMarketplaceAccounts({ marketplace: 'ozon' });

  if (loading) {
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        <div className="rounded-md border border-dashed border-border/60 p-2 text-[11px] text-muted-foreground">
          Загрузка магазинов…
        </div>
      </div>
    );
  }

  if (error && accounts.length === 0) {
    return (
      <div role="status" className="text-xs">
        Не удалось получить магазины.{' '}
        <button type="button" className="text-primary underline" onClick={() => void reload()}>Повторить</button>
      </div>
    );
  }

  if (accounts.length === 0) {
    return (
      <div className="space-y-1">
        <Label>{label}</Label>
        <div className="rounded-md border border-dashed border-border/60 p-3 text-[11px] text-muted-foreground">
          Нет подключённых магазинов.{' '}
          <Link
            href="/app/settings/integrations"
            className="font-medium text-primary hover:underline"
          >
            Подключить Ozon →
          </Link>
        </div>
      </div>
    );
  }

  const active = selectOzonShop(accounts, value);
  const auto = selectOzonShop(accounts, null);
  const defaultLabel = aggregate ? 'Все активные магазины' : auto ? 'Авто · ' + auto.name : 'Выберите магазин';

  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value || null)}
        className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
      >
        <option value="">{defaultLabel}</option>
        {value && !active && <option value={value} disabled>Магазин недоступен</option>}
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name || a.clientId}
            {a.perfConnected ? (a.perfStatus === 'error' ? ' · Проверьте рекламу' : ' · Performance') : ''}
          </option>
        ))}
      </select>
      {showPerfStatus && active && (
        <div className="text-[10px] text-muted-foreground">
          {active.perfConnected ? (
            <>
              {active.perfStatus === 'error'
                ? 'Последняя загрузка рекламы не удалась. Проверьте подключение Performance API.'
                : 'Performance API подключён.'}
              {active.perfLastSyncAt &&
                ` Последняя успешная загрузка рекламы · ${new Date(active.perfLastSyncAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК.`}
            </>
          ) : (
            <>
              Performance API не подключён.{' '}
              <Link
                href="/app/settings/integrations"
                className="text-primary hover:underline"
              >
                Подключить →
              </Link>
            </>
          )}
        </div>
      )}
    </div>
  );
}
