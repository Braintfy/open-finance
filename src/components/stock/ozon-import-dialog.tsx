// PURPOSE: Review exact Ozon shop cards and pack quantities before creating local warehouse links.
'use client';

import { useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { OzonImportCandidate, OzonImportResult, previewOzonImport } from '@/lib/stock/import-ozon';
import { stockQuantity } from './document-input';
import { stockFetch, type StockSaved } from './stock-api';
import { Reading, useWarehouseData } from './warehouse-ui';

type Props = { open: boolean; onClose: () => void; onDone: (text: string) => void };
type Selection = { qty: string; revision: string };
const allowed = (c: OzonImportCandidate) => !c.linkedItemId && !c.unavailable;
const quantity = (raw: string) => {
  const n = stockQuantity(raw);
  return n && n <= 999 ? n : null;
};
const step = 50;

export function OzonImportDialog(props: Props) {
  return props.open ? <ImportForm {...props} /> : null;
}

function ImportForm({ onDone, onClose }: Props) {
  const { data, error, refresh, loading } = useWarehouseData<Awaited<ReturnType<typeof previewOzonImport>>>('/api/stock/import?mode=ozon');
  const [selected, setSelected] = useState<Record<string, Selection>>({});
  const [search, setSearch] = useState('');
  const [all, setAll] = useState(false);
  const [limit, setLimit] = useState(step);
  const [review, setReview] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const cards = data?.candidates ?? [];
  const term = search.trim().toLocaleLowerCase('ru');
  const chosen = cards.filter((c) => selected[c.unitProductId]);
  const stale = chosen.length !== Object.keys(selected).length ||
    chosen.some((c) => !allowed(c) || c.revision !== selected[c.unitProductId].revision);
  const invalid = chosen.some((c) => !quantity(selected[c.unitProductId].qty));
  const canSubmit = !saving && !loading && !stale && !invalid && chosen.length > 0;
  const filtered = review ? chosen : cards.filter((c) => (all || !c.linkedItemId) &&
    [c.shop, c.article, c.sku, c.name].join(' ').toLocaleLowerCase('ru').includes(term));
  const visible = filtered.slice(0, limit);
  const hidden = chosen.length - visible.filter((c) => selected[c.unitProductId]).length;
  const selectable = visible.filter(allowed);
  const resetList = (value: boolean) => {
    setReview(value);
    setLimit(step);
    if (list.current) list.current.scrollTop = 0;
  };
  function toggle(rows: OzonImportCandidate[], checked: boolean) {
    setFailure(''); setMessage('');
    setSelected((old) => {
      const next = { ...old };
      for (const c of rows) {
        if (checked) next[c.unitProductId] ??= { qty: '1', revision: c.revision };
        else delete next[c.unitProductId];
      }
      return next;
    });
  }
  async function run() {
    if (!review || !canSubmit || busy.current) return;
    busy.current = true;
    setSaving(true); setFailure('');
    const result = await stockFetch<OzonImportResult & Pick<StockSaved, 'warehouse'>>('/api/stock/import', {
      method: 'POST',
      body: JSON.stringify({
        unitProductIds: Object.keys(selected),
        qtyPerUnit: Object.fromEntries(Object.entries(selected).map(([id, s]) => [id, quantity(s.qty)])),
        revisions: Object.fromEntries(Object.entries(selected).map(([id, s]) => [id, s.revision])),
      }),
    });
    busy.current = false; setSaving(false);
    if (!result.ok) { setFailure(result.error); refresh(); return; }
    const { itemsCreated, linksCreated, warehouse } = result.data;
    const text = `Создано товаров · ${itemsCreated}. Добавлено привязок · ${linksCreated}.` +
      (warehouse?.delayed ? ' Сверка отложена. Проверьте «Списания Ozon».' : warehouse?.sales || warehouse?.returns
        ? ` Списаний Ozon — ${warehouse.sales}, возвратов — ${warehouse.returns}.` : '');
    setMessage(text); setSelected({}); setSearch(''); resetList(false); onDone(text); refresh();
  }
  return <Dialog open onOpenChange={(value) => { if (!value && !busy.current) onClose(); }}>
    <DialogContent className="grid max-h-[94dvh] w-[calc(100%-1rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl p-0">
      <DialogHeader className="min-w-0 space-y-2 border-b p-4 text-left">
        <DialogTitle className="pr-6">{review ? 'Проверка привязок' : 'Товары из Ozon'}</DialogTitle>
        <DialogDescription>{review
          ? 'Проверьте количество на одну продажу. Для товаров с остатками начнётся сверка FBS. Остатки в кабинете Ozon не изменятся.'
          : 'Артикул продавца станет артикулом склада. Укажите число одинаковых единиц на одну продажу. Для разных компонентов используйте «Себестоимость и комплекты».'}</DialogDescription>
        {!review && <div className="flex flex-wrap items-center gap-2 text-xs">
          <Input className="min-w-44 flex-1" aria-label="Поиск по карточкам" type="search" value={search}
            placeholder="Товар, артикул, SKU, магазин" onChange={(e) => { setSearch(e.target.value); resetList(false); }} />
          <label className="flex items-center gap-2"><input type="checkbox" checked={all}
            onChange={(e) => { setAll(e.target.checked); resetList(false); }} />Включая привязанные</label>
        </div>}
        {!review && data && <div className="flex flex-wrap items-center gap-3 text-xs">
          <Button size="sm" variant="outline" disabled={!selectable.length} onClick={() => toggle(selectable, true)}>Выбрать видимые · {selectable.length}</Button>
          <span className="text-muted-foreground">Уже привязано · {data.totals.alreadyLinked}</span>
        </div>}
      </DialogHeader>
      <div ref={list} className="min-w-0 divide-y overflow-y-auto overscroll-contain">
        {!data ? <Reading error={error} refresh={refresh} /> : !visible.length
          ? <div className="p-5 text-center text-sm text-muted-foreground">{term ? 'Совпадений нет' : !cards.length ?
            'Сначала синхронизируйте каталог Ozon.' : 'Все карточки уже привязаны.'}</div> :
          visible.map((c) => {
            const id = c.unitProductId, entry = selected[id];
            const offer = c.article || c.sku || 'Без артикула';
            const suggestion = c.suggestedQtyPerUnit;
            return <article key={id} className="flex min-w-0 flex-wrap items-center gap-2 p-4 text-sm">
              <label className="flex min-w-44 flex-1 items-start gap-2">
                <input type="checkbox" className="mt-1 shrink-0 accent-primary" disabled={!allowed(c) || saving || review}
                  aria-label={'Выбрать ' + offer} checked={!!entry} onChange={(e) => toggle([c], e.target.checked)} />
                <span className="min-w-0 space-y-1 break-words">
                  <span className="block font-medium">{c.name || offer}</span>
                  <span className="block text-xs text-muted-foreground">{c.shop} · {offer} · SKU {c.sku || '—'}</span>
                  <span className="block text-xs">{c.linkedItemId ? 'Привязано · ' + c.linkedItemSku : c.unavailable ||
                    (c.existingItemId ? 'Связать с существующим артикулом' : 'Создать товар на складе')}</span>
                </span>
              </label>
              {entry && <div className="grid gap-1">
                <label className="grid gap-1 text-xs text-muted-foreground">На продажу
                  <Input className="h-8 w-20 text-foreground" aria-label={'Количество для ' + offer} inputMode="numeric" maxLength={4}
                    value={entry.qty} disabled={saving} aria-invalid={!quantity(entry.qty)}
                    onChange={(e) => setSelected({ ...selected, [id]: { ...entry, qty: e.target.value } })} />
                </label>
                {suggestion > 1 && suggestion <= 999 && !review && <Button variant="link" className="h-auto p-0" size="sm"
                  onClick={() => setSelected({ ...selected, [id]: { ...entry, qty: String(suggestion) } })}>Из названия · {suggestion}</Button>}
              </div>}
            </article>;
          })}
        {filtered.length > limit && <Button variant="ghost" className="w-full" onClick={() => setLimit(limit + step)}>Показать ещё · осталось {filtered.length - limit}</Button>}
        {data?.truncated && <p className="p-3 text-xs">Загружены первые 2 000 карточек. Непривязанные показаны первыми.</p>}
      </div>
      <DialogFooter className="min-w-0 gap-2 border-t p-4 sm:flex-wrap sm:items-center">
        <div className="min-w-0 flex-1 text-xs" role="status">
          {failure || (stale ? 'Карточки изменились. Сбросьте выбор и проверьте список.' : invalid ? 'Укажите от 1 до 999 единиц на продажу.' :
            message || `Выбрано · ${chosen.length}` + (hidden > 0 ? ` · Вне списка ${hidden}` : ''))}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {!!Object.keys(selected).length && (!review || stale) && <Button variant="ghost" size="sm" disabled={saving}
            onClick={() => { setSelected({}); setFailure(''); resetList(false); }}>Сбросить</Button>}
          <Button variant="outline" size="sm" disabled={saving} onClick={() => review ? resetList(false) : onClose()}>{review ? 'Назад' : 'Закрыть'}</Button>
          <Button size="sm" disabled={!canSubmit} onClick={() => review ? run() : resetList(true)}>
            {review && <Download />}{saving ? 'Сохраняем…' : review ? 'Добавить на склад' : 'Проверить выбор'}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
