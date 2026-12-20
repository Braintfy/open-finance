// PURPOSE: Bulk entry of dated component costs without a spreadsheet. Blank rows remain unchanged.
'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { addDays, isIsoDate } from '@/lib/metrics/period';
import type { CostEdit, CostView } from '@/lib/stock/cost-editor';
import { activeVersion, nextVersionDay } from '@/lib/stock/cost-plan';
import { stockPrice } from './document-input';
import { ConfirmPriceDate, PriceDay, type ViewItem } from './cost-dialog';
import { stockFetch } from './stock-api';
import { dayText, fieldClass, priceText } from './warehouse-ui';

export function PriceListDialog({ data: snapshot, items: initialItems, onSave, onClose }: {
  data: CostView; items: ViewItem[]; onSave: (message: string) => void; onClose: () => void;
}) {
  const [items] = useState(initialItems);
  const [data] = useState(snapshot);
  const [day, setDay] = useState(data.historical ? data.fromDate : data.today);
  const [nextDay, setNextDay] = useState('');
  const [basis, setBasis] = useState(data.basis);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [q, setQ] = useState('');
  const [saving, setSaving] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [limit, setLimit] = useState(100);
  const busy = useRef(false);
  const [error, setError] = useState('');
  const search = q.trim().toLocaleLowerCase('ru');
  const filtered = items.filter((item) => [item.sku, item.name].join(' ').toLocaleLowerCase('ru').includes(search));
  const edited = items.filter((i) => draft[i.id]?.trim());
  const invalid = edited.filter((i) => stockPrice(draft[i.id]) === null);
  const allowed = !invalid.length && edited.length > 0 && edited.length <= 100 && isIsoDate(day) && day <= data.today &&
    day >= '2000-01-01' && (!data.lockedThrough || day > data.lockedThrough);
  const close = () => {
    if (!busy.current) { if (edited.length) setDiscard(true); else onClose(); }
  };
  async function save() {
    if (!allowed || busy.current) return;
    const body: CostEdit = { day, prices: edited.map((i) => ({ itemId: i.id, rev: i.rev, basis, kopecks: stockPrice(draft[i.id])! })) };
    busy.current = true;
    setSaving(true);
    setError('');
    const result = await stockFetch('/api/stock/costs', { method: 'POST', body: JSON.stringify(body) });
    busy.current = false;
    setSaving(false);
    if (!result.ok) return setError(result.error);
    onSave(`Сохранено цен с ${dayText(day)} — ${edited.length}.`);
  }
  return <Dialog open onOpenChange={(v) => { if (!v) close(); }}>
    <DialogContent className="h-[min(92dvh,780px)] w-[calc(100%-1rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl p-0">
      <div inert={saving || discard} className="min-w-0 space-y-3 border-b p-4">
        <DialogHeader className="pr-8 text-left">
          <DialogTitle>Ввод цен списком</DialogTitle>
          <DialogDescription>До 100 цен за раз. Пустые поля ничего не меняют. Цена действует во всех комплектах до следующей записи.</DialogDescription>
        </DialogHeader>
        <PriceDay day={day} setDay={(date) => {
          if (date === day) return;
          if (!edited.length) setDay(date);
          else if (isIsoDate(date)) setNextDay(date);
        }} today={data.today} locked={data.lockedThrough} />
        <div className="flex gap-2">
          <Input type="search" aria-label="Поиск по ценам" className="min-w-0" placeholder="Артикул или название" value={q} onChange={(e) => setQ(e.target.value)} />
          <select aria-label="База НДС для новых цен" className={fieldClass + ' shrink-0'} value={basis}
            onChange={(e) => setBasis(e.target.value === 'net' ? 'net' : 'gross')}>
            <option value="gross">С НДС</option><option value="net">Без НДС</option>
          </select>
        </div>
      </div>
      <div inert={saving || discard} className="min-w-0 divide-y overflow-y-auto">
        <div className="sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_7rem] bg-muted px-4 py-2 text-xs font-medium sm:grid-cols-[minmax(0,1fr)_9rem_8rem]">
          <span>Товар на складе</span><span className="hidden sm:block">На выбранную дату</span><span>Новая цена, ₽</span>
        </div>
        {filtered.slice(0, limit).map((item) => {
          const known = activeVersion(item.prices, day)?.kopecks ?? activeVersion(item.history, day)?.kopecks;
          const until = nextVersionDay(item.prices, day);
          const value = draft[item.id] ?? '';
          return <label key={item.id} className="grid grid-cols-[minmax(0,1fr)_7rem] items-center px-4 py-2 hover:bg-muted/30 focus-within:bg-primary/5 sm:grid-cols-[minmax(0,1fr)_9rem_8rem]">
            <div className="min-w-0 pr-2 text-sm">
              <div className="line-clamp-2 break-words">{item.name || item.sku}</div>
              <div className="break-all text-xs text-muted-foreground">{item.sku} · {item.unit}<span className="sm:hidden"> · {priceText(known)}</span></div>
              {item.gap && <div className="text-xs text-amber-800 dark:text-amber-300">Нужна цена на {dayText(item.gap)}</div>}
              {!!value.trim() && isIsoDate(day) && <div className="text-xs text-primary">{until
                ? 'По ' + dayText(addDays(until, -1)) + ' включительно' : 'Изменит цену и на сегодня'}</div>}
            </div>
            <span className="hidden text-sm tabular-nums sm:block">{priceText(known)}</span>
            <Input aria-label={'Цена ' + item.sku} maxLength={22} placeholder="₽" className="min-w-0 text-right tabular-nums"
              aria-invalid={!!value.trim() && stockPrice(value) === null} inputMode="decimal" value={value}
              onChange={(e) => setDraft({ ...draft, [item.id]: e.target.value })} />
          </label>;
        })}
        {!filtered.length && <p className="p-5 text-sm text-muted-foreground">Товаров не найдено</p>}
        {filtered.length > limit && <Button variant="ghost" className="w-full" onClick={() => setLimit(limit + 100)}>Ещё товары</Button>}
      </div>
      {nextDay && <ConfirmPriceDate next={nextDay} cancel={() => setNextDay('')} accept={() => {
        setDay(nextDay); setNextDay(''); setError('');
      }} />}
      <DialogFooter className="min-w-0 items-stretch gap-2 border-t p-4 sm:items-center">
        <div className="min-w-0 flex-1 text-xs text-muted-foreground" role="status">
          {discard ? 'Закрыть без сохранения правок?' : <>
            Заполнено {edited.length} из 100
            {q && edited.some((i) => !filtered.includes(i)) && ' · В том числе скрытые поиском'}
            {invalid.length > 0 && <span className="block text-destructive">Проверьте цену · {invalid[0].sku}</span>}
            {error && <span className="block text-destructive">{error}</span>}
          </>}
        </div>
        <div className="flex justify-end gap-2">
          {discard ? <><Button variant="outline" onClick={() => setDiscard(false)}>Продолжить</Button><Button variant="destructive" onClick={onClose}>Закрыть</Button></> :
            <><Button variant="outline" disabled={saving} onClick={close}>Отмена</Button><Button onClick={save} disabled={!allowed || saving}>
              {saving ? 'Сохраняем…' : 'Сохранить цены'}</Button></>}
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function CreateStockItemDialog({ done, close }: { done: (item: ViewItem) => void; close: () => void }) {
  const [sku, setSku] = useState('');
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('шт');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function create() {
    if (saving || !sku.trim() || !name.trim()) return;
    setSaving(true); setError('');
    const res = await stockFetch<{ item: { id: string } }>('/api/stock/items', {
      method: 'POST', body: JSON.stringify({ sku: sku.trim(), name: name.trim(), unit: unit.trim() || 'шт' }),
    });
    if (!res.ok) { setError(res.error); setSaving(false); return; }
    const view = await stockFetch<{ data: CostView }>('/api/stock/costs', { cache: 'no-store' });
    const item = view.ok && view.data.data.items.find((i) => i.id === res.data.item.id);
    if (!item) { setError('Товар добавлен. Обновите список, чтобы увидеть его.'); return; }
    done(item);
  }
  return <Dialog open onOpenChange={(v) => { if (!v && (!saving || error)) close(); }}>
    <DialogContent className="max-h-[92dvh] w-[calc(100%-1rem)] overflow-y-auto rounded-xl">
      <DialogHeader className="pr-6 text-left"><DialogTitle>Новый складской товар</DialogTitle>
        <DialogDescription>Создаётся только на вашем складе. Можно добавить упаковку или отдельную деталь комплекта.</DialogDescription>
      </DialogHeader>
      <label className="grid gap-1 text-sm">Название<Input value={name} disabled={saving} maxLength={500} autoFocus onChange={(e) => setName(e.target.value)} /></label>
      <div className="flex gap-3">
        <label className="grid min-w-0 flex-1 gap-1 text-sm">Внутренний артикул<Input maxLength={80} value={sku} disabled={saving} onChange={(e) => setSku(e.target.value)} /></label>
        <label className="grid w-24 gap-1 text-sm">Единица<Input maxLength={16} value={unit} disabled={saving} onChange={(e) => setUnit(e.target.value)} /></label>
      </div>
      {error && <div role="alert" className="text-sm text-destructive">{error}</div>}
      <DialogFooter className="gap-2"><Button variant="outline" disabled={saving && !error} onClick={close}>Отмена</Button>
        <Button onClick={create} disabled={!name.trim() || !sku.trim() || saving}>Добавить на склад</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
