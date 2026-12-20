// PURPOSE: Link each Ozon shop + offer explicitly. Guesses, hidden rows and dosage mismatches never auto-save.
'use client';

import { useState } from 'react';
import { Link2, Plus, Save, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { MatchingScreenRow } from '@/lib/stock/import-ozon';
import type { MatchItem } from '@/lib/stock/links';
import { stockQuantity } from './document-input';
import { ItemPicker } from './stock-doc-dialog';
import { stockFetch, type StockSaved } from './stock-api';
import { Reading, useWarehouseData } from './warehouse-ui';

type Props = { open: boolean; onClose: () => void; onDone: (notice: string) => void; initialSearch?: string };
type Screen = { rows: MatchingScreenRow[]; items: MatchItem[]; truncated?: boolean };
type Choice = { revision: string; itemId: string; qty: string };
const key = (row: MatchingScreenRow) => JSON.stringify([row.accountId, row.externalId, row.externalSku]);
const validQty = (raw: string) => (stockQuantity(raw) ?? 1000) <= 999;
const common = (row: MatchingScreenRow, qty: string) => ({
  revision: row.revision, channel: 'ozon', scopeKey: row.accountId, accountId: row.accountId, unitProductId: row.unitProductId,
  externalId: row.externalId, externalSku: row.externalSku, qtyPerUnit: stockQuantity(qty), matchSource: 'manual',
});

export function MatchingDialog(props: Props) {
  return props.open ? <OpenMatching {...props} /> : null;
}

function OpenMatching({ onClose, onDone, initialSearch }: Props) {
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [query, setQuery] = useState(initialSearch ?? '');
  const [all, setAll] = useState(Boolean(initialSearch));
  const [limit, setLimit] = useState(30);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [create, setCreate] = useState<MatchingScreenRow | null>(null);
  const [discard, setDiscard] = useState(false);
  const { data, error, refresh } = useWarehouseData<Screen>('/api/stock/links?mode=screen&includeLinked=1&limit=1000');
  const products = data?.items ?? [];
  const rows = data?.rows ?? [];
  const search = query.trim().toLocaleLowerCase('ru');
  const matches = rows.filter((r) => (all || !r.linkedItemId || r.needsRepair) &&
    [r.externalId, r.externalSku, r.name, r.shop].join(' ').toLocaleLowerCase('ru').includes(search));
  const active = rows.filter((row) => !!choices[key(row)]);
  const links = active.map((row) => {
    const choice = choices[key(row)];
    return { ...common(row, choice.qty), itemId: choice.itemId };
  });
  const hidden = active.filter((row) => !matches.slice(0, limit).includes(row)).length;
  const invalid = active.some((r) => !choices[key(r)].itemId || !validQty(choices[key(r)].qty));
  const stale = Object.keys(choices).length !== active.length ||
    active.some((r) => r.revision !== choices[key(r)].revision);
  const close = () => {
    if (busy) return;
    if (create) setCreate(null);
    else if (active.length) setDiscard(true);
    else onClose();
  };
  const submit = async () => {
    if (busy || stale || invalid || (!create && !links.length)) return;
    const payload = create ? { createItem: {
      sku: create.externalId, name: create.name || create.externalId, barcode: create.barcode, link: common(create, '1'),
    } } : { links };
    setBusy(true); setProblem(''); setNotice('');
    const res = await stockFetch<Pick<StockSaved, 'warehouse'>>('/api/stock/links', {
      method: 'POST', body: JSON.stringify(payload),
    });
    setBusy(false);
    if (!res.ok) { setProblem(res.error); setCreate(null); return; }
    const n = res.data.warehouse;
    const message = 'Сохранено привязок · ' + (create ? 1 : links.length) +
      (n?.delayed ? '. Сверка отложена.' : n?.sales || n?.returns ? `. Списаний — ${n.sales}, возвратов — ${n.returns}.` : '');
    setNotice(message);
    setCreate(null); setChoices({}); onDone(message); refresh();
  };

  return <Dialog open onOpenChange={(o) => { if (!o) close(); }}>
    <DialogContent className="grid max-h-[94dvh] w-[calc(100%-1rem)] max-w-4xl grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl p-0">
      <DialogHeader className="min-w-0 border-b p-4 pr-9 text-left">
        <DialogTitle className="flex items-center gap-2"><Link2 className="size-4" />Сопоставление с Ozon</DialogTitle>
        <DialogDescription>Выберите товар и количество на одну продажу. После сохранения склад сверит продажи FBS. Состав комплектов меняется в «Себестоимости».</DialogDescription>
        <div className="flex min-w-0 flex-wrap items-center gap-3 pt-1" inert={busy || !!create || discard}>
          <Input aria-label="Найти карточку Ozon" type="search" disabled={busy || !!create || discard} className="min-w-44 flex-1" placeholder="Артикул, SKU или название" value={query}
            onChange={(e) => { setQuery(e.target.value); setLimit(30); }} />
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={busy || !!create || discard} checked={all}
            onChange={(e) => { setAll(e.target.checked); setLimit(30); }} />Включая привязанные</label>
        </div>
      </DialogHeader>
      <div className="min-h-24 min-w-0 divide-y overflow-y-auto overscroll-contain" inert={busy || !!create || discard}>
        {!data ? <Reading error={error} refresh={refresh} /> : <>
          {!matches.length && <p className="p-6 text-center text-sm text-muted-foreground">
            {query ? 'Нет совпадений' : all ? 'Карточек Ozon пока нет' : 'Все загруженные карточки привязаны'}
          </p>}
          {matches.slice(0, limit).map((r, index) => {
            const id = key(r);
            const selected = choices[id];
            const value = selected?.itemId ?? r.linkedItemId ?? '';
            const qty = selected?.qty ?? String(r.linkedQty);
            const patch = (change: Partial<Choice>) => {
              setProblem(''); setNotice('');
              setChoices((old) => ({ ...old, [id]: { revision: r.revision, itemId: value, qty, ...change } }));
            };
            return <article key={id} inert={busy || !!create || discard} className="grid min-w-0 items-center gap-3 p-4 text-sm sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
              <div className="min-w-0">
                <h3 className="line-clamp-2 break-words font-medium">{r.name || r.externalId}</h3>
                <p className="break-words text-xs text-muted-foreground">{r.shop} · {r.externalId} · SKU {r.externalSku ?? '—'} · FBO {r.fbo ?? '—'} · FBS {r.fbs ?? '—'}</p>
                {r.needsRepair && <p className="text-xs text-amber-700 dark:text-amber-300">Проверьте новый SKU и выберите товар заново</p>}
              </div>
              {r.linkedItemId && !r.needsRepair ? <div className="min-w-0 break-words text-xs text-muted-foreground">
                <div>Связано с {products.find((p) => p.id === r.linkedItemId)?.sku ?? 'товаром склада'}</div>
                Состав и количество меняются с выбранной даты в «Себестоимости и комплектах».
              </div> : <div className="min-w-0 space-y-1">
                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1"><ItemPicker items={products} index={index} value={value}
                    onChange={(itemId) => patch({ itemId, qty: String(r.candidates.find((c) => c.itemId === itemId)?.qtyPerUnit ?? r.linkedQty) })} /></div>
                  <label className="grid w-16 shrink-0 gap-1 text-xs text-muted-foreground">Единиц
                    <Input className="h-8 px-2 text-foreground" value={qty} aria-label={'Единиц для ' + r.externalId} maxLength={3}
                      inputMode="numeric" aria-invalid={!validQty(qty)} onChange={(e) => patch({ qty: e.target.value })} />
                  </label>
                </div>
                {selected ? <Button variant="link" size="sm" className="h-7 px-0" onClick={() => {
                  setChoices((old) => { const next = { ...old }; delete next[id]; return next; });
                }}><Undo2 />Сбросить</Button> : !value && <div className="flex flex-wrap items-center gap-2">
                  {r.suggestion && !r.suggestion.ambiguous && <Button className="h-auto max-w-full whitespace-normal px-0 text-left" size="sm" variant="link"
                    onClick={() => patch({ itemId: r.suggestion!.itemId, qty: String(r.suggestion!.qtyPerUnit) })}>
                    Подставить {products.find((p) => p.id === r.suggestion?.itemId)?.sku} × {r.suggestion.qtyPerUnit}
                  </Button>}
                  <Button className="h-7 px-1" size="sm" variant="ghost" disabled={!!active.length || r.externalId.length > 80} title={active.length ? 'Сначала сохраните или сбросьте выбранные привязки' : undefined}
                    onClick={() => setCreate(r)}><Plus />Создать товар</Button>
                </div>}
              </div>}
            </article>;
          })}
          {matches.length > limit && <Button className="w-full" variant="ghost" onClick={() => setLimit(limit + 30)}>Ещё позиции</Button>}
          {data.truncated && <p className="p-3 text-xs text-muted-foreground">Показаны первые 1 000 карточек. Сначала сопоставьте позиции без привязок.</p>}
        </>}
      </div>
      <DialogFooter className="min-w-0 gap-2 border-t p-4 sm:items-center">
        <div role="status" className="min-w-0 flex-1 break-words text-xs">
          {discard ? 'Закрыть без сохранения привязок?' : create ? 'Создать товар ' + create.externalId + ' и учитывать по одной единице на продажу?' :
            problem || notice || (stale ? 'Список обновился, откройте форму заново.' : invalid ? 'Выберите товар и количество от 1 до 999.' :
            'Выбрано · ' + active.length + (hidden ? ' · Вне списка ' + hidden : ''))}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {discard ? <><Button variant="outline" onClick={() => setDiscard(false)}>Продолжить</Button>
            <Button variant="destructive" onClick={onClose}>Закрыть</Button></> : <>
            <Button variant="outline" onClick={close} disabled={busy}>{create ? 'Отмена' : 'Закрыть'}</Button>
            <Button onClick={submit} disabled={busy || stale || invalid || (!create && !active.length)}><Save />
              {busy ? 'Сохраняем…' : create ? 'Создать и связать' : 'Сохранить привязки'}</Button>
          </>}
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
