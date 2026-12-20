// PURPOSE: Choose existing hub accounts or connect a seller without returning stored credentials to the page.
'use client';

import Link from 'next/link';
import { useState } from 'react';
import {
  ArrowDownToLine,
  Eye,
  KeyRound,
  LoaderCircle,
  Pause,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  storeLabel,
  type AccountPair,
  type Preview,
  type TransferAccount,
} from '@/lib/product-transfer/model';
import { plural } from '@/lib/product-transfer/compare';
import { errorText, request, type Catalog } from './data';
import { Cancel, Modal, Notice, Select } from './ui';

type Market = TransferAccount['marketplace'];
type Connection = { market: Market; existing?: TransferAccount };

function ConnectStore({
  connection,
  save,
  close,
  remove,
  accounts,
}: {
  connection: Connection;
  accounts: TransferAccount[];
  remove: (account: TransferAccount) => void;
  save: (account: TransferAccount, readOnly: boolean) => void;
  close: () => void;
}) {
  const { market, existing } = connection;
  const wb = market === 'wb';
  const [name, setName] = useState(existing?.name ?? '');
  const [clientId, setClientId] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  async function disconnect() {
    if (!existing || !wb || !removing || !confirmed || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(
        '/api/marketplaces/accounts/' + encodeURIComponent(existing.id),
        { method: 'DELETE' },
      );
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok)
        throw new Error(result?.error ?? 'Не удалось отключить магазин WB.');
      remove(existing);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const valid = wb
    ? token.trim().length >= 12
    : token.trim().length >= 8 && !!name.trim() && !!clientId.trim();
  async function connect() {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      if (wb) {
        const result = await request<{ account: TransferAccount; readOnly: boolean }>({
          action: 'connect',
          name: name.trim(),
          token: token.trim(),
          accountId: existing?.id,
        });
        save(result.account, result.readOnly);
      } else {
        const response = await fetch('/api/marketplaces/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            marketplace: 'ozon',
            name: name.trim(),
            clientId: clientId.trim(),
            apiKey: token.trim(),
            syncSettings: { transferOnly: true },
          }),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data?.ok)
          throw new Error(data?.error ?? 'Не удалось подключить Ozon.');
        save(
          {
            id: data.account.id,
            name: data.account.name,
            marketplace: 'ozon',
            sellerHint: clientId.trim().slice(-4),
          },
          false,
        );
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setToken('');
    }
  }
  if (removing && existing && wb)
    return (
      <Modal
        title="Отключить магазин WB?"
        description={storeLabel(existing, accounts)}
        close={close}
        busy={busy}
        footer={
          <>
            <Cancel close={close} disabled={busy} />
            <Button variant="destructive" disabled={!confirmed || busy} onClick={disconnect}>
              Отключить
            </Button>
          </>
        }
      >
        <div className="ot-text space-y-4">
          <p>
            Open Finance удалит подключение, черновики и шаблоны этого магазина у всех
            пользователей. Магазин с журналом отправок отключить нельзя. Товары и остатки на WB
            останутся без изменений.
          </p>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="ot-tick mt-1"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              disabled={busy}
            />
            Подтверждаю удаление подключения и черновиков
          </label>
          {error && <Notice tone="error">{error}</Notice>}
        </div>
      </Modal>
    );
  return (
    <Modal
      title={existing ? 'Обновить токен WB' : wb ? 'Подключить Wildberries' : 'Подключить Ozon'}
      description={
        wb
          ? 'Персональный токен продавца из раздела «Интеграции по API» кабинета WB.'
          : 'Укажите Client-Id и ключ Seller API с доступом к товарам. Проверим доступ при первой загрузке. Новый магазин будет использоваться только для переноса. Обычную синхронизацию можно включить в настройках интеграций.'
      }
      busy={busy}
      close={close}
      footer={
        <>
          <Cancel close={close} disabled={busy} />
          <Button className="ot-primary" disabled={!valid || busy} onClick={connect}>
            {busy ? 'Подключаем…' : existing ? 'Проверить и сохранить' : 'Подключить'}
          </Button>
        </>
      }
    >
      <div className="ot-text space-y-4">
        {wb && (
          <div className="space-y-2 rounded-xl bg-muted/60 p-3">
            <p>
              <b>Карточки и фото.</b> Нужен доступ к «Контенту». С правом только на чтение доступен
              предпросмотр.
            </p>
            <p>
              <b>Остатки FBS.</b> Дополнительно нужны «Маркетплейс» с записью и «Цены и скидки» для
              сверки.
            </p>
            {existing && (
              <p>
                Проверим, что новый токен относится к тому же продавцу ·{' '}
                {storeLabel(existing, accounts)}.
              </p>
            )}
          </div>
        )}
        <label className="block">
          Название магазина{wb ? ' (необязательно)' : ''}
          <input
            className="ot-input mt-1 block w-full"
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={wb ? 'По умолчанию из WB' : 'Например, основной магазин'}
          />
        </label>
        {!wb && (
          <label className="block">
            Client-Id Ozon
            <input
              className="ot-input mt-1 block w-full"
              maxLength={200}
              autoComplete="off"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
            />
          </label>
        )}
        <label className="block">
          {wb ? 'Токен WB' : 'Ключ Seller API'}
          <input
            type="password"
            autoComplete="new-password"
            className="ot-input mt-1 block w-full"
            spellCheck={false}
            maxLength={wb ? 16384 : 500}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="shrink-0" size={16} />
          Ключ хранится на сервере в зашифрованном виде. При подключении товары не публикуются.
        </p>
        {wb && existing && (
          <button
            type="button"
            className="text-xs text-destructive underline underline-offset-4"
            disabled={busy}
            onClick={() => {
              setError('');
              setToken('');
              setRemoving(true);
            }}
          >
            Отключить магазин WB
          </button>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </Modal>
  );
}

export function Connections({
  accounts,
  pair,
  catalog,
  preview,
  loading,
  disabled,
  select,
  add,
  disconnect,
  read,
  compare,
}: {
  accounts: TransferAccount[];
  pair: AccountPair;
  catalog: Catalog;
  preview: Preview | null;
  loading: boolean;
  disabled: boolean;
  select: (market: Market, id: string) => void;
  add: (a: TransferAccount, readOnly: boolean) => void;
  disconnect: (a: TransferAccount) => void;
  read: (resume: boolean) => void;
  compare: () => void;
}) {
  const [connection, setConnection] = useState<Connection | null>(null);
  const locked = disabled || loading || catalog.loading;
  return (
    <div className="ot-connections">
      {(['ozon', 'wb'] as const).map((market) => {
        const wb = market === 'wb';
        const label = wb ? 'Wildberries' : 'Ozon';
        const stores = accounts.filter((a) => a.marketplace === market);
        const id = wb ? pair.wbId : pair.ozonId;
        const existing = stores.find((a) => a.id === id);
        return (
          <section className="ot-shop ot-panel" key={market} aria-label={label}>
            <div className={'ot-logo ot-logo-' + market} aria-hidden>
              {wb ? 'WB' : 'OZON'}
            </div>
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold">{label}</h2>
                <span className="ot-kicker">{wb ? '02 / Куда' : '01 / Откуда'}</span>
              </div>
              {stores.length ? (
                <Select
                  label={'Магазин ' + label}
                  value={id}
                  disabled={locked}
                  placeholder="Выберите магазин"
                  options={stores.map((s) => ({ value: s.id, label: storeLabel(s, accounts) }))}
                  onChange={(value) => select(market, value)}
                />
              ) : (
                <p className="ot-text text-muted-foreground">
                  {wb
                    ? 'Подключите кабинет для сверки карточек и требований.'
                    : 'Подключите магазин, чтобы получить каталог по API.'}
                </p>
              )}
            </div>
            <div className="ot-shop-actions">
              {existing ? (
                <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                  {wb ? (
                    <button
                      disabled={locked}
                      className="flex items-center gap-1.5 hover:text-foreground"
                      onClick={() => setConnection({ market, existing })}
                    >
                      <KeyRound size={14} />
                      Токен
                    </button>
                  ) : (
                    <Link
                      className="flex items-center gap-1.5 hover:text-foreground"
                      href="/app/settings/integrations"
                    >
                      <Settings2 size={14} />
                      Настройки
                    </Link>
                  )}
                  <button
                    disabled={locked}
                    className="flex items-center gap-1 hover:text-foreground"
                    onClick={() => setConnection({ market })}
                  >
                    <Plus size={14} />
                    Магазин
                  </button>
                </div>
              ) : stores.length ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={locked}
                  onClick={() => setConnection({ market })}
                >
                  <Plus />
                  Добавить магазин
                </Button>
              ) : null}
              {!stores.length ? (
                <Button
                  className="ot-primary"
                  disabled={locked}
                  onClick={() => setConnection({ market })}
                >
                  <Plus />
                  Подключить {label}
                </Button>
              ) : wb ? (
                <Button
                  className={preview ? '' : 'ot-go'}
                  variant={preview ? 'outline' : 'default'}
                  disabled={locked || !id || !pair.ozonId || !catalog.complete}
                  onClick={compare}
                >
                  {loading ? (
                    <LoaderCircle className="animate-spin" />
                  ) : preview ? (
                    <RefreshCw />
                  ) : (
                    <Eye />
                  )}
                  {loading
                    ? 'Сверяем с WB…'
                    : preview
                      ? 'Обновить сверку'
                      : 'Предварительная загрузка'}
                </Button>
              ) : catalog.loading ? (
                <Button variant="outline" onClick={catalog.pause}>
                  <Pause />
                  Пауза · {catalog.items.length}
                </Button>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {catalog.resumable && (
                    <Button variant="outline" disabled={locked} onClick={() => read(true)}>
                      Продолжить
                    </Button>
                  )}
                  <Button
                    className={catalog.complete ? 'ot-refresh' : 'ot-refresh ot-primary'}
                    variant={catalog.complete ? 'outline' : 'default'}
                    disabled={locked || !id}
                    onClick={() => read(false)}
                  >
                    {catalog.complete ? <RefreshCw /> : <ArrowDownToLine />}
                    {catalog.complete ? 'Обновить товары' : 'Выгрузить все товары'}
                  </Button>
                </div>
              )}
            </div>
            {existing && (
              <div
                className="col-span-full flex flex-wrap items-center gap-1.5 border-t pt-3 text-xs text-muted-foreground"
                aria-live="polite"
              >
                {wb ? (
                  preview ? (
                    <>
                      <span className="ot-pill ot-good">Сверено</span>С учётом корзины ·{' '}
                      {preview.cards.length} <span aria-hidden>·</span> Можно создать ·{' '}
                      {preview.quota}
                    </>
                  ) : loading ? (
                    'Проверяем карточки и загружаем предметы…'
                  ) : (
                    'При сверке ничего не отправляется на продажу'
                  )
                ) : catalog.complete ? (
                  <>
                    <span className="ot-pill ot-good">Загружено</span>
                    {plural(catalog.items.length)} · Архив{' '}
                    {catalog.items.filter(({ product: p }) => p.archived).length}
                  </>
                ) : catalog.loading ? (
                  'Получено · ' + plural(catalog.items.length)
                ) : (
                  'Включим архив, характеристики и фото'
                )}
              </div>
            )}
          </section>
        );
      })}
      {connection && (
        <ConnectStore
          connection={connection}
          accounts={accounts}
          remove={disconnect}
          close={() => setConnection(null)}
          save={(a, r) => {
            setConnection(null);
            add(a, r);
          }}
        />
      )}
    </div>
  );
}
