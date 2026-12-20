// PURPOSE: Manual transfers, marketplace acceptance, regrading and dated physical inventory counts.
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRightLeft, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { isIsoDate } from '@/lib/metrics/period';
import type { InventoryRow } from '@/lib/stock/inventory';
import { stockPrice, stockQuantity } from './document-input';
import { stockCount, validateMove, type MoveLine, type StockMoveKind } from './move-input';
import { formatMoney, stockFetch, type StockSaved } from './stock-api';
import { ItemPicker } from './stock-doc-dialog';

export type { StockMoveKind } from './move-input';
type Props = { open: boolean; kind: StockMoveKind; onClose: () => void; onSaved: (doc: StockSaved) => void };
type Item = { id: string; sku: string; name: string };
type Place = { code: string; name: string; kind: string; authority: 'ledger' | 'external'; isActive: boolean };
type Settings = { ledgerStartDate: string | null; lockedThrough: string | null; costBasis: 'gross' | 'net' };
type Directory = { places: Place[]; items: Item[]; settings: Settings };
type LineDraft = MoveLine & { key: string };

const descriptions = {
  transfer: ['Перемещение', 'При перемещении между своими складами стоимость переносится вместе с товаром. На Ozon FBO остаток ведёт маркетплейс.'],
  accept: ['Приёмка на складе маркетплейса', 'Укажите, сколько отгрузили и сколько приняли. Пустое поле означает, что принято всё. Недостача попадёт в потери.'],
  regrade: ['Пересортица', 'Выберите учтённый товар и тот, который нашли вместо него. Количество и стоимость переносятся целиком.'],
  adjust: ['Инвентаризация', 'Укажите факт на конец дня. Сохраним и совпавшие остатки. Поздние операции Ozon по этим товарам до конца этого дня попадут на проверку.'],
};

function newLine(): LineDraft {
  return { key: Math.random().toString(36).slice(2), itemId: '', qty: '1', acceptedQty: '', toItemId: '', factQty: '', priceRub: '' };
}

const today = () => moscowDateString(new Date());

export function StockMoveDialog(props: Props) {
  // Unmount between visits so a slow response cannot populate another document.
  return props.open ? <MoveForm key={props.kind} {...props} /> : null;
}

function MoveForm({ kind, onClose, onSaved }: Props) {
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [readError, setReadError] = useState('');
  const [retry, setRetry] = useState(0);
  const [docDate, setDocDate] = useState(today);
  const [from, setFrom] = useState(kind === 'accept' ? 'transit_ozon' : 'own');
  const [to, setTo] = useState(kind === 'accept' ? 'ozon_fbo' : 'transit_ozon');
  const [comment, setComment] = useState('');
  const [lines, setLines] = useState<LineDraft[]>(() => [newLine()]);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; rows: Map<string, InventoryRow>; error?: string }>();
  const adjust = kind === 'adjust';
  const [countSubmission] = useState(() => adjust ? crypto.randomUUID() : undefined);
  const single = adjust || kind === 'regrade';
  const { items = [], places = [], settings } = directory ?? {};
  const ledger = places.filter((p) => p.authority === 'ledger');
  const date = today();
  const dateError = !isIsoDate(docDate) || docDate > date
    ? 'Укажите сегодняшнюю или более раннюю дату по Москве.'
    : settings?.lockedThrough && docDate <= settings.lockedThrough
      ? 'Период закрыт. Выберите более позднюю дату.'
      : settings?.ledgerStartDate && docDate < settings.ledgerStartDate
        ? 'Дата раньше начала складского учёта.' : '';
  const placeError = !ledger.some((p) => p.code === from) || (!single && !places.some((p) => p.code === to))
    ? 'Выберите доступное место хранения.' : !single && from === to ? 'Выберите разные места.' : '';

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, cache: 'no-store' as const };
    setReadError('');
    void Promise.all([
      stockFetch<{ items: Item[] }>('/api/stock/items?limit=2000', options),
      stockFetch<{ places: Place[]; settings: Settings }>('/api/stock/settings', options),
    ]).then(([list, setup]) => {
      if (controller.signal.aborted) return;
      if (!list.ok) return setReadError(list.error);
      if (!setup.ok) return setReadError(setup.error);
      if (!Array.isArray(list.data.items) || !Array.isArray(setup.data.places) || !setup.data.settings) {
        return setReadError('Не удалось прочитать товары или места хранения.');
      }
      setDirectory({
        items: list.data.items, settings: setup.data.settings,
        places: setup.data.places.filter((p) => p.isActive && p.kind !== 'virtual' && p.code !== 'ozon_fbs'),
      });
    });
    return () => controller.abort();
  }, [retry]);

  const selected = adjust && !dateError && !placeError && directory
    ? [...new Set(lines.map((l) => l.itemId).filter(Boolean))].sort().join(',') : '';
  const key = selected ? [selected, docDate, from, refresh].join('|') : '';
  const current = key && snapshot?.key === key ? snapshot : null;
  const pending = !!key && !current;

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const ids = selected.split(',');
    const rows = new Map<string, InventoryRow>();
    const fail = (message: string) => setSnapshot({ key, rows: new Map(), error: message });
    async function load() {
      for (let i = 0; i < ids.length; i += 50) {
        const query = new URLSearchParams({ inventoryDate: docDate, place: from });
        const batch = ids.slice(i, i + 50);
        for (const id of batch) query.append('itemId', id);
        const result = await stockFetch<{ rows: InventoryRow[] }>('/api/stock/docs?' + query, {
          cache: 'no-store', signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!result.ok) return fail(result.error);
        if (!Array.isArray(result.data.rows) || result.data.rows.length !== batch.length) {
          return fail('Остатки загружены не полностью.');
        }
        for (const row of result.data.rows) {
          if (!row || !batch.includes(row.itemId) || rows.has(row.itemId) || !Number.isSafeInteger(row.qty) ||
            (row.unitPriceKopecks !== null && !Number.isSafeInteger(row.unitPriceKopecks))) {
            return fail('Проверьте данные об остатках.');
          }
          rows.set(row.itemId, row);
        }
      }
      setSnapshot({ key, rows });
    }
    void load();
    return () => controller.abort();
  }, [key, selected, docDate, from]);

  const draft = useMemo(() => validateMove(kind, lines, current?.rows ?? new Map(), settings?.costBasis ?? 'gross'),
    [kind, lines, current, settings?.costBasis]);
  const validation = dateError || placeError || (!draft.ok && draft.error);
  const canSave = !!directory && !readError && !pending && !current?.error && !validation && !saving;

  function clearCount() {
    setError('');
    if (!adjust) return;
    setSnapshot(undefined);
    setLines((prior) => prior.map((l) => ({ ...l, factQty: '', priceRub: '' })));
  }
  function patchLine(key: string, patch: Partial<LineDraft>) {
    setError('');
    if (adjust && patch.itemId !== undefined) setRefresh((n) => n + 1);
    setLines((prior) => prior.map((l) => l.key === key ? { ...l, ...patch } : l));
  }
  async function submit() {
    if (!draft.ok || !canSave || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    const result = await stockFetch<StockSaved>('/api/stock/docs', {
      method: 'POST',
      body: JSON.stringify({
        kind, docDate, countSubmission, fromPlaceCode: from, toPlaceCode: single ? from : to,
        reason: adjust ? 'recount' : null, costBasis: draft.costBasis,
        comment: comment.trim() || null, lines: draft.lines, post: true,
      }),
    });
    savingRef.current = false;
    setSaving(false);
    if (!result.ok || !result.data.docId) {
      setError(result.ok ? 'Проверьте журнал документов перед повторной отправкой.' : result.error);
      if (adjust) setRefresh((n) => n + 1);
      return;
    }
    onSaved(result.data);
    onClose();
  }

  function choosePlace(label: string, value: string, options: Place[], change: (next: string) => void) {
    return (
      <label className="min-w-0 space-y-1">
        <span>{label}</span>
        <Select value={value} disabled={saving} onValueChange={(v) => { if (v !== value) { clearCount(); change(v); } }}>
          <SelectTrigger aria-label={label} className="min-w-0 [&>span]:truncate"><SelectValue /></SelectTrigger>
          <SelectContent>{options.map((p) => <SelectItem key={p.code} value={p.code}>{p.name}</SelectItem>)}</SelectContent>
        </Select>
      </label>
    );
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !savingRef.current) onClose(); }}>
      <DialogContent className="flex max-h-[94dvh] w-[calc(100%-1rem)] max-w-3xl flex-col gap-3 overflow-hidden rounded-lg p-3 sm:p-5">
        <DialogHeader className="shrink-0 pr-6 text-left">
          <DialogTitle className="flex items-center gap-2">
            <ArrowRightLeft className="h-4 w-4 shrink-0" />{descriptions[kind][0]}
          </DialogTitle>
          <DialogDescription className="text-xs">{descriptions[kind][1]}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
          {readError && <Alert variant="destructive"><AlertDescription>
            {readError} <Button size="sm" variant="outline" onClick={() => setRetry((n) => n + 1)}>Повторить</Button>
          </AlertDescription></Alert>}
          {!readError && !directory && <p role="status" className="text-sm">Загрузка товаров и складов…</p>}
          {directory && !items.length && <p role="status" className="text-sm">Сначала добавьте товары в номенклатуру.</p>}
          {directory && items.length > 0 && (
            <fieldset disabled={saving} className="min-w-0 space-y-3 p-1 text-xs">
              <div className="grid min-w-0 gap-2 min-[430px]:grid-cols-2 md:grid-cols-4">
                <label className="min-w-0 space-y-1">
                  <span>Дата операции (МСК)</span>
                  <Input type="date" max={date} min={settings?.ledgerStartDate ?? undefined} value={docDate}
                    aria-invalid={!!dateError} onChange={(e) => { clearCount(); setDocDate(e.target.value); }} />
                </label>
                {choosePlace(single ? 'Место' : 'Откуда', from, ledger, setFrom)}
                {!single && choosePlace('Куда', to, places, setTo)}
                <label className={single ? 'min-w-0 space-y-1 min-[430px]:col-span-2' : 'min-w-0 space-y-1'}>
                  <span>Комментарий</span>
                  <Input value={comment} maxLength={4000} placeholder={single ? 'Причина или примечание' : 'Номер поставки'} onChange={(e) => setComment(e.target.value)} />
                </label>
              </div>
              {docDate < date && !dateError && <p className="text-amber-700 dark:text-amber-400">
                После проведения склад пересчитает себестоимость с {docDate.split('-').reverse().join('.')}.
              </p>}
              {items.length >= 2000 && <p className="text-muted-foreground">Загружены первые 2 000 товаров.</p>}
              {adjust && <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1 text-muted-foreground">При смене даты или склада факт нужно ввести заново.</span>
                <Button type="button" variant="outline" size="sm" disabled={!key || pending}
                  onClick={() => { setError(''); setRefresh((n) => n + 1); }}>
                  <RefreshCw className="h-3.5 w-3.5" /> Обновить расчёт
                </Button>
              </div>}
              <div className="min-w-0 divide-y divide-border rounded-md border">
                {lines.map((line, i) => {
                  const prior = current?.rows.get(line.itemId);
                  const fact = stockCount(line.factQty);
                  const delta = prior && fact !== null ? fact - prior.qty : null;
                  const surplus = delta !== null && delta > 0;
                  const qty = stockQuantity(line.qty);
                  const accepted = line.acceptedQty.trim() ? stockCount(line.acceptedQty) : qty;
                  return (
                    <fieldset key={line.key} className="min-w-0 space-y-2 p-2">
                      <div className="flex min-w-0 items-end gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <span>{kind === 'regrade' ? 'Было' : 'Товар'} · {i + 1}</span>
                          <ItemPicker items={items} value={line.itemId} index={i}
                            onChange={(itemId) => {
                              if (line.itemId !== itemId) patchLine(line.key, {
                                itemId, toItemId: '', factQty: '', priceRub: '', acceptedQty: '',
                              });
                            }} />
                        </div>
                        <Button type="button" variant="ghost" size="sm" aria-label={`Удалить строку ${i + 1}`}
                          onClick={() => {
                            setError('');
                            setLines((prior) => prior.length === 1 ? [newLine()] : prior.filter(l => l.key !== line.key));
                          }}>
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                      {adjust ? (
                        <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-4">
                          <div className="space-y-1"><span>По журналу</span>
                            <div className="flex h-8 items-center tabular-nums">{prior?.qty ?? '—'}</div>
                          </div>
                          <label className="min-w-0 space-y-1">
                            <span>Факт</span>
                            <Input className="h-8" inputMode="numeric" maxLength={18} disabled={!prior}
                              value={line.factQty} placeholder="Количество"
                              aria-invalid={!!line.factQty && fact === null}
                              onChange={(e) => patchLine(line.key, { factQty: e.target.value })} />
                          </label>
                          <div className="space-y-1">
                            <span>Разница</span>
                            <div className="flex h-8 items-center font-medium tabular-nums">
                              {delta === null ? '—' : surplus ? '+' + delta : delta}
                            </div>
                          </div>
                          {surplus && prior && (
                            <label className="min-w-0 space-y-1">
                              <span>{prior.unitPriceKopecks === null ? 'Цена, ₽' : 'Средняя'} {prior.estimated && '· оценка'}</span>
                              {prior.unitPriceKopecks === null
                                ? <Input className="h-8" inputMode="decimal" maxLength={28} value={line.priceRub}
                                    placeholder="За единицу" aria-invalid={stockPrice(line.priceRub) === null}
                                    onChange={(e) => patchLine(line.key, { priceRub: e.target.value })} />
                                : <span className="flex min-h-8 items-center break-all tabular-nums">{formatMoney(prior.unitPriceKopecks, true)}</span>}
                              <span className="block text-[11px] text-muted-foreground">
                                {(prior.basis ?? settings?.costBasis) === 'net' ? 'Без НДС' : 'С НДС'}
                              </span>
                            </label>
                          )}
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-4">
                          {kind === 'regrade' && <div className="col-span-2 min-w-0 space-y-1 sm:col-span-3">
                            <span>Оказалось</span>
                            <ItemPicker label="Фактический товар" items={items.filter((item) => item.id !== line.itemId)}
                              index={i} value={line.toItemId} onChange={(toItemId) => patchLine(line.key, { toItemId })} />
                          </div>}
                          <label className="min-w-0 space-y-1">
                            <span>{kind === 'accept' ? 'Отгружено' : 'Количество'}</span>
                            <Input className="h-8" inputMode="numeric" maxLength={18} value={line.qty} aria-invalid={qty === null}
                              onChange={(e) => patchLine(line.key, { qty: e.target.value })} />
                          </label>
                          {kind === 'accept' && <label className="min-w-0 space-y-1">
                            <span>Принято</span>
                            <Input className="h-8" inputMode="numeric" placeholder="Всё" maxLength={18} value={line.acceptedQty}
                              aria-invalid={accepted === null || qty === null || accepted > qty}
                              onChange={(e) => patchLine(line.key, { acceptedQty: e.target.value })} />
                          </label>}
                        </div>
                      )}
                    </fieldset>
                  );
                })}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" size="sm" variant="outline" disabled={lines.length >= (kind === 'regrade' ? 500 : 1000)}
                  onClick={() => { setError(''); setLines((prev) => [...prev, newLine()]); }}>
                  <Plus className="h-3.5 w-3.5" /> Строка
                </Button>
                {draft.ok && adjust && <span>Проверено · {draft.lines.length}. Расхождений · {draft.lines.filter(l => l.qty > 0).length}</span>}
                {draft.ok && draft.shortage > 0 && <span className="text-amber-700 dark:text-amber-400">Недостача {draft.shortage} шт.</span>}
              </div>
            </fieldset>
          )}
        </div>
        {(error || current?.error) && <Alert variant="destructive">
          <AlertDescription>{[error, current?.error].filter(Boolean).join(' ')}</AlertDescription>
        </Alert>}
        <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-end gap-2">
          <div className="min-w-0 flex-1 basis-40 text-xs text-muted-foreground" role="status">
            {pending ? 'Расчёт остатка…' : !current?.error && directory && items.length > 0 && validation}
          </div>
          <Button variant="ghost" onClick={onClose} disabled={saving}>Отмена</Button>
          <Button onClick={submit} disabled={!canSave}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Провести
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
