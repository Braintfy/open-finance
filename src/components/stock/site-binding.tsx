// PURPOSE: Confirm a single Restoremind stock group against an exact FBS offer or a warehouse item.
'use client';

import { useState } from 'react';
import { Check, Link2, Loader2, Search, Unlink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import type { SiteItems, SiteRow, SiteStatus, SiteTarget } from '@/lib/store-inventory/contract';
import {
  amount,
  canLink,
  type Envelope,
  siteEndpoint,
  useSiteEdit,
  useSiteSearch,
  warningClass,
} from './site-feed';
import { useWarehouseData } from './warehouse-ui';

export function TargetSummary({ target: t }: { target: SiteTarget }) {
  return (
    <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
      <p className="text-sm font-medium">{t.name}</p>
      <p className="text-xs text-muted-foreground">
        {t.kind === 'ozon' ? 'Ozon FBS' : 'Свой склад'} · {t.sku}
        {t.shop && <> · {t.shop}</>} · {amount(t.qty)} шт. на продажу
      </p>
      {t.parts.length > 0 && (
        <ul className="space-y-0.5 border-l-2 pl-2 text-xs">
          {t.parts.map((p, i) => (
            <li key={i}>
              {p.name} · {p.sku} × {amount(p.qty)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Items({ chosen, choose }: { chosen?: SiteTarget; choose: (item: SiteTarget) => void }) {
  const [query, setQuery] = useState('');
  const q = useSiteSearch(query);
  const { data, loading, error, refresh } = useWarehouseData<Envelope<SiteItems>>(
    siteEndpoint + '?' + new URLSearchParams({ view: 'items', q }),
  );
  const waiting = loading || q !== query.trim();
  const items = data?.data;
  return (
    <div className="min-w-0 space-y-2">
      <label className="relative block">
        <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
        <Input
          type="search"
          aria-label="Поиск на своём складе"
          placeholder="Название или артикул на складе"
          className="h-9 pl-8"
          maxLength={100}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {waiting ? (
        <p role="status" className="text-xs text-muted-foreground">
          Ищем на складе…
        </p>
      ) : !items ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span role="alert">{error || 'Не удалось загрузить товары.'}</span>
          <Button variant="outline" size="sm" onClick={refresh}>
            Повторить
          </Button>
        </div>
      ) : !items.items.length ? (
        <p role="status" className="text-xs text-muted-foreground">
          {q ? 'Совпадений нет. Попробуйте другой запрос.' : 'Товаров на своём складе пока нет.'}
        </p>
      ) : (
        <>
          <div
            className="max-h-52 divide-y overflow-y-auto overscroll-contain rounded-lg border"
            role="group"
            aria-label="Товары на складе"
          >
            {items.items.map((item) => {
              const picked = chosen?.kind === 'item' && chosen.id === item.id;
              return (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={picked}
                  onClick={() => choose(item)}
                  className={
                    'flex w-full min-w-0 items-center justify-between gap-2 p-2.5 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ' +
                    (picked ? 'bg-primary/10' : 'hover:bg-muted')
                  }
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {item.name}
                    <span className="block text-xs text-muted-foreground">
                      {item.sku} ·{' '}
                      {item.own == null
                        ? 'Нет начального остатка'
                        : 'На складе ' + amount(item.own) + ' шт.'}
                    </span>
                  </span>
                  {picked && <Check aria-hidden className="size-4 shrink-0 text-primary" />}
                </button>
              );
            })}
          </div>
          {items.more && (
            <p className="text-xs text-muted-foreground">
              Показаны первые 40 товаров. Уточните запрос.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function canBind(status: SiteStatus, row: SiteRow) {
  return canLink(status) && row.status === 'ready' &&
    (row.source === 'hub' || (!!row.observedAt && Date.parse(row.observedAt) + 900_000 > Date.now()));
}

type Source = { row: SiteRow; status: SiteStatus };
type Props = Source & { loading: boolean; onSaved: (message: string) => void };
export function SiteBinding(props: Props) {
  const { status, row, loading } = props;
  // Keep the revision the operator actually saw even if a background refresh replaces this row.
  const [source, setSource] = useState<Source | null>(null);
  const [locked, setLocked] = useState(false);
  const active = canBind(status, row);
  if (!status.canEdit || (!source && !active && !row.hasBinding)) return null;
  return (
    <Dialog
      open={!!source}
      onOpenChange={(open) => {
        if (!locked) setSource(open ? { status, row } : null);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" disabled={loading}>
          {active ? <Link2 aria-hidden /> : <Unlink aria-hidden />}
          {row.hasBinding ? (active ? 'Изменить' : 'Отвязать') : 'Привязать'}
        </Button>
      </DialogTrigger>
      {source && (
        <Editor {...props} original={source} lock={setLocked} close={() => setSource(null)} />
      )}
    </Dialog>
  );
}

function Editor({
  row: current,
  status: live,
  loading,
  onSaved,
  original,
  lock,
  close,
}: Props & {
  original: Source;
  lock: (busy: boolean) => void;
  close: () => void;
}) {
  const { row, status } = original;
  const { linked, suggested } = row;
  const [unlink, setUnlink] = useState(!canBind(status, row));
  const [manual, setManual] = useState(!suggested || linked?.kind === 'item');
  const [target, setTarget] = useState<SiteTarget | undefined>(
    linked?.kind === 'item' ? linked : undefined,
  );
  const [units, setUnits] = useState(linked?.kind === 'item' ? String(linked.qty) : '1');
  const { busy, error, submit } = useSiteEdit();
  const changed =
    status.scope !== live.scope ||
    status.revision !== live.revision ||
    row.fingerprint !== current.fingerprint ||
    row.linkRevision !== current.linkRevision;
  const active = canBind(live, current) && canBind(status, row);
  const item = manual ? target : suggested;
  const qty = manual ? Number(units) : suggested?.qty;
  const valid = !manual || (/^[1-9]\d{0,5}$/.test(units) && Number(units) <= 100000);
  const same = linked && item?.kind === linked.kind && linked.id === item.id && qty === linked.qty;
  const blocked =
    changed ||
    !live.canEdit ||
    loading ||
    busy ||
    (unlink ? !row.hasBinding : !active || !item || !valid || same);

  async function save() {
    if (blocked || (!unlink && (!canBind(live, current) || !canBind(status, row)))) return;
    const binding = {
      scope: status.scope,
      revision: status.revision,
      poolId: row.poolId,
      fingerprint: row.fingerprint,
      linkRevision: row.linkRevision,
    };
    lock(true);
    try {
      const done = () => {
        close();
        onSaved(unlink ? 'Привязка снята.' : linked ? 'Привязка обновлена.' : 'Товар привязан.');
      };
      if (unlink) await submit({ ...binding, action: 'unlink' }, done);
      else if (item && qty)
        await submit({ ...binding, action: 'link', kind: item.kind, id: item.id, qty }, done);
    } finally {
      lock(false);
    }
  }
  return (
    <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-1.5rem)] max-w-xl grid-cols-[minmax(0,1fr)] overflow-y-auto rounded-xl p-4 [overflow-wrap:anywhere] sm:p-5">
      <DialogHeader className="pr-6 text-left">
        <DialogTitle>
          {unlink ? 'Снять привязку?' : linked ? 'Изменить привязку' : 'Привязать к складу'}
        </DialogTitle>
        <DialogDescription>
          Restoremind · {row.label} · {row.offerId || row.poolId}
        </DialogDescription>
      </DialogHeader>
      {linked && (
        <div className="space-y-1.5 rounded-lg bg-muted/50 p-3">
          <p className="text-xs text-muted-foreground">Сейчас привязано</p>
          <TargetSummary target={linked} />
        </div>
      )}
      {!unlink && active && !changed && (
        <>
          {suggested && (
            <div className="flex flex-wrap gap-1 rounded-lg bg-muted/50 p-1">
              <Button
                size="sm"
                variant={manual ? 'ghost' : 'outline'}
                aria-pressed={!manual}
                onClick={() => setManual(false)}
              >
                Совпадение Ozon FBS
              </Button>
              <Button
                size="sm"
                variant={manual ? 'outline' : 'ghost'}
                aria-pressed={manual}
                onClick={() => setManual(true)}
              >
                Выбрать товар вручную
              </Button>
            </div>
          )}
          {manual ? (
            <div className="min-w-0 space-y-3">
              <Items
                chosen={target}
                choose={(entry) => {
                  if (entry.id !== target?.id) setUnits('1');
                  setTarget(entry);
                }}
              />
              {target && (
                <div className="rounded-lg border p-3">
                  <p className="mb-2 text-sm">
                    Выбрано · <strong>{target.name}</strong> · {target.sku}
                  </p>
                  <label className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    Сколько штук нужно на одну продажу
                    <Input
                      inputMode="numeric"
                      autoComplete="off"
                      value={units}
                      onChange={(e) => setUnits(e.target.value)}
                      className="w-24"
                      aria-invalid={!valid}
                    />
                  </label>
                  {!valid && (
                    <p className="mt-1 text-xs text-destructive" role="alert">
                      Введите целое число от 1 до 100 000.
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : (
            suggested && (
              <div className="rounded-lg border p-3">
                <TargetSummary target={suggested} />
                <p className="mt-2 text-xs text-muted-foreground">
                  {suggested.own === null
                    ? 'Для расчёта нужны начальные остатки компонентов.'
                    : 'Возможное число продаж со своего склада · ' + amount(suggested.own)}
                </p>
              </div>
            )
          )}
        </>
      )}
      <p className="text-xs leading-5 text-muted-foreground">
        {row.shared && 'Изменение затронет все варианты с общим остатком. '}
        {unlink
          ? 'Сравнение со своим складом прекратится.'
          : 'Привязка используется для сравнения остатков.'}{' '}
        Движений по складу и изменений на сайте или в Ozon не будет.
      </p>
      {changed ? (
        <p className={warningClass + ' text-xs'} role="alert">
          Данные изменились. Закройте окно и проверьте привязку заново.
        </p>
      ) : (
        !active &&
        !unlink && (
          <p className={warningClass + ' text-xs'} role="alert">
            Для привязки нужны актуальные данные сайта.
          </p>
        )
      )}
      {error && !changed && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <DialogFooter className="gap-2 sm:space-x-0">
        {row.hasBinding && !unlink && !changed && (
          <Button
            className="sm:mr-auto"
            variant="ghost"
            disabled={busy}
            onClick={() => setUnlink(true)}
          >
            <Unlink aria-hidden />
            Отвязать
          </Button>
        )}
        <Button variant="outline" disabled={busy} onClick={close}>
          Отмена
        </Button>
        <Button variant={unlink ? 'destructive' : 'default'} disabled={!!blocked} onClick={save}>
          {busy && <Loader2 aria-hidden className="motion-safe:animate-spin" />}
          {unlink ? 'Снять привязку' : linked ? 'Сохранить изменения' : 'Подтвердить привязку'}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
