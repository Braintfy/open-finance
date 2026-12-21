// PURPOSE: Private inventory API setup with explicit read-only scopes, issuer checks and local key removal.
'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ExternalLink, KeyRound, Loader2, LockKeyhole } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import {
  READ_PROVIDERS,
  type ReadAccount,
  type ReadProvider,
} from '@/lib/marketplaces/read-policy';
import type { ReadCommand } from '@/lib/marketplaces/read-request';

export type ReaderSettings = { scope: string; accounts: ReadAccount[] };
const date = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  dateStyle: 'short',
  timeStyle: 'short',
});

function Instructions({ provider }: { provider: ReadProvider }) {
  return (
    <div className="space-y-1 text-xs leading-5 text-muted-foreground">
      {provider === 'wb' ? (
        <p>
          Создайте <strong className="text-foreground">персональный токен</strong> в «Интеграциях по
          API». При ручной настройке выберите «Только чтение», категории «Контент», «Маркетплейс» и
          «Аналитика».
        </p>
      ) : (
        <p>
          В кабинете продавца откройте «Настройки → API и модули». Создайте{' '}
          <strong className="text-foreground">Api-Key</strong> с доступом «Просмотр товаров и
          карточек». Кабинет и магазины определим по ключу.
        </p>
      )}
      <details>
        <summary className="w-fit cursor-pointer font-medium text-foreground">
          Какие права пригодятся позже
        </summary>
        <p>
          {provider === 'wb'
            ? 'Для продаж и начислений — «Статистика» и «Финансы». Для рекламы — «Продвижение». Сохраните режим «Только чтение».'
            : 'Для продаж и начислений — «Просмотр информации о заказах» и «Просмотр финансовой информации и отчётности». Для рекламы — «Просмотр информации о продвижении товаров».'}
        </p>
        <a
          href={READ_PROVIDERS[provider].docs}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2"
        >
          Инструкция площадки <ExternalLink className="size-3" aria-hidden />
        </a>
      </details>
    </div>
  );
}

function ReaderDetails({ account }: { account: ReadAccount }) {
  const extras = [
    account.sales && 'Продажи',
    account.finance && 'Финансы',
    account.ads && 'Реклама',
  ].filter(Boolean);
  return (
    <div className="min-w-0 space-y-1">
      <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">
        {account.name}{' '}
        <span className="text-xs font-normal text-muted-foreground">· {account.sellerHint}</span>
      </p>
      {account.disabled ? (
        <p className="text-xs text-muted-foreground">Отключено. Ключ удалён из Open Finance.</p>
      ) : (
        <div className="text-xs leading-5 text-muted-foreground">
          <p>
            Проверено {date.format(new Date(account.checkedAt))} МСК
            {account.expiresAt && !account.expired && (
              <> · Действует до {date.format(new Date(account.expiresAt))} МСК</>
            )}
          </p>
          {account.expired && (
            <p className="text-destructive">
              Срок токена истёк. Замените его для повторной проверки.
            </p>
          )}
          {account.provider === 'yandex' && (
            <p
              className={
                account.available < account.total ? 'text-amber-700 dark:text-amber-400' : ''
              }
            >
              Магазины с доступом к API · {account.available} из {account.total}
            </p>
          )}
          <p>Доступ для чтения · {['Товары', 'Остатки', ...extras].join(' · ')}</p>
        </div>
      )}
    </div>
  );
}

export function MarketReader({
  provider,
  settings,
  premium,
}: {
  provider: ReadProvider;
  settings: ReaderSettings | null | undefined;
  premium: boolean;
}) {
  const config = READ_PROVIDERS[provider];
  const router = useRouter();
  const rows = settings?.accounts.filter((row) => row.provider === provider) ?? [];
  const [editor, setEditor] = useState<ReadAccount | 'connect' | null>(() =>
    rows.length ? null : 'connect',
  );
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const extra = premium || !rows.some((row) => !row.disabled);
  const editing = editor && editor !== 'connect' ? editor : null;
  const tokenId = 'market-reader-' + provider;

  function edit(value: typeof editor) {
    setEditor(value);
    setMessage(null);
  }

  async function run(command: ReadCommand) {
    if (busy.current) return;
    busy.current = true;
    setPending('id' in command ? command.id : 'connect');
    setMessage(null);
    try {
      const response = await fetch('/api/marketplaces/read-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Market-Reader': '1' },
        body: JSON.stringify(command),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) {
        setMessage({ ok: false, text: result.error || 'Не удалось проверить ключ.' });
        return;
      }
      setEditor(null);
      const text =
        command.action === 'disconnect'
          ? 'Подключение отключено. Для отзыва токена откройте кабинет площадки.'
          : command.action === 'verify'
            ? 'Доступ подтверждён.'
            : 'Доступ подтверждён, ключ сохранён.';
      setMessage({ ok: true, text });
      router.refresh();
    } catch {
      setMessage({
        ok: false,
        text: 'Не удалось получить ответ. Обновите страницу и проверьте подключение.',
      });
    } finally {
      if (field.current) field.current.value = '';
      busy.current = false;
      setPending(null);
    }
  }

  return (
    <section
      id={provider}
      aria-labelledby={provider + '-title'}
      className="min-w-0 scroll-mt-4 space-y-3 rounded-xl border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={provider + '-title'} className="text-base font-semibold">
          {config.name}
        </h2>
        <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs">
          <LockKeyhole className="size-3.5" aria-hidden /> Только чтение
        </span>
      </div>
      {!settings ? (
        <p className="text-xs text-muted-foreground">
          {settings === null
            ? 'Подключить площадку может владелец или администратор.'
            : 'Не удалось открыть подключения. Обновите страницу.'}
        </p>
      ) : (
        <>
          <Instructions provider={provider} />
          {rows.map((row) => {
            const bound = { provider, scope: settings.scope, id: row.id, revision: row.revision };
            return (
              <div
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-3 border-t pt-3"
              >
                <ReaderDetails account={row} />
                <div className="flex flex-wrap gap-2">
                  {!row.disabled && !row.expired && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!!pending || !!editor}
                      onClick={() => run({ ...bound, action: 'verify' })}
                    >
                      {pending === row.id && !editor && <Loader2 className="animate-spin" />}
                      Проверить
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!!pending || !!editor}
                    onClick={() => edit(row)}
                  >
                    {row.disabled ? 'Подключить снова' : 'Заменить ключ'}
                  </Button>
                  {!row.disabled && (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button size="sm" variant="ghost" disabled={!!pending || !!editor}>
                          Отключить
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent className="w-[calc(100%-2rem)] rounded-lg">
                        <AlertDialogHeader>
                          <AlertDialogTitle>Отключить {config.name}?</AlertDialogTitle>
                          <AlertDialogDescription className="[overflow-wrap:anywhere]">
                            Удалим из Open Finance ключ чтения «{row.name}» · {row.sellerHint}. Сам
                            токен в кабинете площадки останется действующим.
                            {provider === 'wb' && ' Ключ переноса товаров сохранится.'}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Отмена</AlertDialogCancel>
                          <AlertDialogAction
                            onClick={() => run({ ...bound, action: 'disconnect', confirmed: true })}
                          >
                            Отключить и удалить ключ
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </div>
              </div>
            );
          })}
          {editor ? (
            <form
              key={editing?.id ?? 'connect'}
              autoComplete="off"
              className="space-y-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const token = field.current?.value.trim();
                if (!token) return field.current?.focus();
                const input = { scope: settings.scope, provider, token };
                void run(
                  editing
                    ? { ...input, action: 'replace', id: editing.id, revision: editing.revision }
                    : { ...input, action: 'connect' },
                );
              }}
            >
              <label
                htmlFor={tokenId}
                className="block text-sm font-medium [overflow-wrap:anywhere]"
              >
                {config.label}
                {editing && ' · ' + editing.name + ' ' + editing.sellerHint}
              </label>
              <div className="flex flex-wrap gap-2">
                <Input
                  id={tokenId}
                  ref={field}
                  type="password"
                  required
                  maxLength={16_384}
                  disabled={!!pending}
                  autoComplete="new-password"
                  spellCheck={false}
                  autoCapitalize="none"
                  className="min-w-0 flex-auto basis-56"
                  placeholder={
                    editing ? 'Новый ключ того же продавца' : 'Вставьте ключ из кабинета'
                  }
                  onChange={() => setMessage(null)}
                />
                <Button type="submit" disabled={!!pending}>
                  {pending ? <Loader2 className="animate-spin" /> : <KeyRound />}Проверить и
                  сохранить
                </Button>
                {!!rows.length && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={!!pending}
                    onClick={() => edit(null)}
                  >
                    Отмена
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {editing
                  ? 'Сначала проверим продавца. При ошибке подключение сохранится без изменений.'
                  : 'Сохраним ключ после проверки продавца и прав.'}
              </p>
            </form>
          ) : (
            extra && (
              <Button
                variant="outline"
                size="sm"
                disabled={!!pending}
                onClick={() => edit('connect')}
              >
                Подключить другой кабинет
              </Button>
            )
          )}
          {message && (
            <p
              className={
                message.ok
                  ? 'text-xs text-emerald-700 dark:text-emerald-400'
                  : 'text-xs text-destructive'
              }
              role={message.ok ? 'status' : 'alert'}
            >
              {message.text}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Автоматическая загрузка остатков с этой площадки пока не включена.
          </p>
        </>
      )}
    </section>
  );
}
