// PURPOSE: Edit one dated component or a complete Ozon offer with a live kopeck-exact preview.
'use client';

import { useRef, useState } from 'react';
import { CirclePlus, History, Package, Plus, RotateCcw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { addDays, isIsoDate } from '@/lib/metrics/period';
import { activeVersion, editorItems, effectiveParts, kitPrice, MAX_PARTS, MAX_UNITS, missingAfterDateChange, nextVersionDay, sameParts, validParts, type Part } from '@/lib/stock/cost-plan';
import type { CostEdit, CostView } from '@/lib/stock/cost-editor';
import { stockPrice, stockQuantity } from './document-input';
import { ItemPicker } from './stock-doc-dialog';
import { stockFetch } from './stock-api';
import { dayText, fieldClass, priceText } from './warehouse-ui';

export type ViewItem = CostView['items'][number];
type ViewLink = CostView['links'][number];
export type EditTarget = { link: ViewLink } | { item: ViewItem };
type Draft = { itemId: string; qty: string };
type PriceInput = { raw: string | null; basis: 'gross' | 'net' };
type Saved = { warehouse: { delayed: boolean; sales: number; returns: number } | null };
const show = (value: number | null | undefined) => value == null ? '' : (value / 100).toFixed(2).replace('.', ',');
const asDraft = (parts: Part[]) => parts.map((p) => ({ itemId: p.itemId, qty: String(p.qty) }));
const dateLabel = (basis: string) => basis === 'net' ? 'без НДС' : basis === 'mixed' ? 'разная база НДС' : 'с НДС';

export function PriceDay({ today, day, locked, setDay }: {
  today: string; day: string; locked: string | null; setDay: (s: string) => void;
}) {
  const lastMonth = addDays(today.slice(0, 8) + '01', -1).slice(0, 8) + '01';
  return <div className="flex flex-wrap items-end gap-2">
    <label className="grid min-w-0 gap-1 text-xs font-medium">
      Действует с
      <Input type="date" className="h-9 min-w-0" max={today} min={locked ? addDays(locked, 1) : '2000-01-01'}
        value={day} onChange={(e) => setDay(e.target.value)} />
    </label>
    <Button type="button" variant="outline" size="sm" aria-pressed={today === day} onClick={() => setDay(today)}>Сегодня</Button>
    <Button type="button" variant="outline" size="sm" disabled={!!locked && lastMonth <= locked} aria-pressed={day === lastMonth}
      onClick={() => setDay(lastMonth)}>С {dayText(lastMonth)}</Button>
    {locked && <span className="text-xs text-muted-foreground">Закрыто по {dayText(locked)}</span>}
  </div>;
}

export function ConfirmPriceDate({ next, cancel, accept, absent = [] }: {
  next: string; absent?: string[]; cancel: () => void; accept: () => void;
}) {
  return <Dialog open onOpenChange={(v) => { if (!v) cancel(); }}>
    <DialogContent className="w-[calc(100%-1rem)] rounded-xl">
      <DialogHeader className="pr-5 text-left">
        <DialogTitle>{absent.length ? 'На выбранную дату состав другой' : 'Перенести правки на ' + dayText(next) + '?'}</DialogTitle>
        <DialogDescription className="break-words">{absent.length
          ? 'На ' + dayText(next) + ' в комплект не входит ' + absent.join(', ') + '. Сначала сохраните или сбросьте правки цен этих товаров.'
          : 'Введённые значения сохранятся в форме и начнут действовать с новой даты после сохранения. Проверьте, не заменят ли они прежнюю запись.'}</DialogDescription>
      </DialogHeader>
      <DialogFooter className="gap-2"><Button onClick={cancel} variant="outline">Оставить дату</Button>
        {!absent.length && <Button onClick={accept}>Перенести правки</Button>}</DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function CostDialog({ data: snapshot, target, onClose, onSave, addItem }: {
  data: CostView; target: EditTarget; onClose: () => void; onSave: (text: string) => void;
  addItem: (created: (item: ViewItem) => void) => void;
}) {
  // Keep the prices and their revisions together while the background list refreshes.
  const [data] = useState(snapshot);
  const [nextDay, setNextDay] = useState('');
  const link = 'link' in target ? target.link : null;
  const item = 'item' in target ? target.item : undefined;
  const [day, setDay] = useState(link?.day ?? item?.gap ?? data.today);
  const [custom, setCustom] = useState<Draft[] | null>(null);
  const [changes, setChanges] = useState<Record<string, PriceInput>>({});
  const [extra, setExtra] = useState<ViewItem[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [discard, setDiscard] = useState(false);
  const busy = useRef(false);
  const byId = editorItems(data.items, extra, item);
  const active = [...byId.values()].filter((i) => i.active);
  const initial = link ? effectiveParts(link.recipes, day, { itemId: link.itemId, qty: link.qty }) : [{ itemId: item!.id, qty: 1 }];
  const fields = custom ?? asDraft(initial);
  const parts = fields.map((p) => ({ itemId: p.itemId, qty: stockQuantity(p.qty) ?? 0 }));
  const valid = validParts(parts) && parts.every((p) => byId.get(p.itemId)?.active);
  const prices = new Map<string, number | null>();
  const bases = new Set<string>();
  const edits: CostEdit['prices'] = [];
  const editing = !!link && custom !== null && !sameParts(initial, parts);
  const absent = nextDay && link ? missingAfterDateChange(link.recipes, nextDay, { itemId: link.itemId, qty: link.qty },
    Object.keys(changes), editing).map(id => byId.get(id)?.sku ?? 'товар') : [];
  const nextRecipe = link && nextVersionDay(link.recipes, day);
  const validDay = isIsoDate(day) && day >= '2000-01-01' && day <= data.today && (!data.lockedThrough || day > data.lockedThrough);
  const controls = fields.map(({ itemId, qty }, index) => {
    const product = byId.get(itemId);
    const version = product && activeVersion(product.prices, day);
    const ledger = product && (day === data.today && product.current?.estimated ? product.current : activeVersion(product.history, day));
    const known = version?.kopecks == null ? ledger : version;
    const until = product && nextVersionDay(product.prices, day);
    const edit = changes[itemId];
    const auto = !!edit && edit.raw === null;
    const basis = edit?.basis ?? (known?.basis === 'net' ? 'net' : known?.basis === 'gross' ? 'gross' : data.basis);
    const raw = edit ? edit.raw ?? '' : show(version?.kopecks);
    const parsed = auto ? null : stockPrice(raw);
    const cost = edit && !auto ? parsed : auto ? ledger?.kopecks ?? null : known?.kopecks ?? null;
    const invalid = !!edit && !auto && parsed === null;
    const realBasis = auto ? ledger?.basis : edit ? basis : known?.basis;
    if (product && edit && !invalid) edits.push({ itemId, rev: product.rev, kopecks: parsed, basis });
    if (cost != null && realBasis) bases.add(realBasis);
    prices.set(itemId, cost);
    const update = (patch: Partial<Draft>) => {
      if (edit && patch.itemId !== undefined && patch.itemId !== itemId) {
        setError('Перед заменой компонента сохраните или сбросьте правку его цены.');
        return;
      }
      setError('');
      setCustom(fields.map((p, i) => i === index ? { ...p, ...patch } : p));
    };
    const change = (raw: string | null, base = basis) => setChanges((old) => ({ ...old, [itemId]: { raw, basis: base } }));
    const removeEdit = () => {
      setError('');
      setChanges((old) => { const next = { ...old }; delete next[itemId]; return next; });
    };
    const count = parts[index].qty;
    return <div key={index} className="grid min-w-0 gap-2 rounded-lg border bg-background p-3">
      {link && <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1"><ItemPicker items={active} value={itemId} index={index} onChange={(id) => update({ itemId: id })} /></div>
        <Button type="button" size="icon" variant="ghost" disabled={fields.length < 2 || !!edit} aria-label={`Убрать компонент ${index + 1}`}
          onClick={() => setCustom(fields.filter((_, i) => i !== index))}><X /></Button>
      </div>}
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        {link && <label className="grid w-20 shrink-0 gap-1 text-xs text-muted-foreground">
          Кол-во, {product?.unit || 'шт'}
          <Input aria-label={`Количество компонента ${index + 1}`} type="text" inputMode="numeric" value={qty}
            className="h-9 text-foreground" maxLength={6} onChange={(e) => update({ qty: e.target.value })} />
        </label>}
        <label className="grid min-w-28 flex-1 gap-1 text-xs text-muted-foreground">
          Цена за {product?.unit || 'ед.'}, ₽
          <Input type="text" inputMode="decimal" value={raw} disabled={!product} maxLength={22}
            aria-label={`Себестоимость за единицу ${index + 1}`} aria-invalid={invalid}
            placeholder={ledger?.kopecks != null ? 'Средняя ' + show(ledger.kopecks) : 'Введите цену'}
            className="h-9 text-foreground tabular-nums" onChange={(e) => change(e.target.value)} />
        </label>
        <select className={fieldClass} aria-label={`База НДС ${index + 1}`} disabled={!product || !raw}
          value={basis} onChange={(e) => change(raw, e.target.value === 'net' ? 'net' : 'gross')}>
          <option value="gross">С НДС</option><option value="net">Без НДС</option>
        </select>
        {link && <div className="ml-auto min-w-24 py-2 text-right text-sm font-medium tabular-nums">{priceText(count && cost != null ? count * cost : null)}</div>}
      </div>
      {product && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{product.start ? 'На складе ' + product.own + ' ' + product.unit : 'Остатки не введены'}</span>
        {invalid ? <span className="text-destructive">Цена от 0 до 20 млн ₽, до двух знаков после запятой.</span> :
          auto ? <span>Будет использоваться средняя по поступлениям</span> :
          edit ? <span className="text-primary">Для всех комплектов с этим товаром</span> :
          known ? <span>{known.estimated ? 'По поступлениям' : 'С ' + dayText(known.day)} · {priceText(known.kopecks)}</span> : <span>Стоимость не задана</span>}
        {isIsoDate(day) && (edit || (data.historical && version?.kopecks != null)) && <span>{until
          ? 'До ' + dayText(addDays(until, -1)) + ' включительно' : 'Действует и сегодня'}</span>}
        {version?.kopecks != null && !auto && <button type="button" className="underline underline-offset-2" onClick={() => change(null)}>По поступлениям</button>}
        {link && edit && <span>Чтобы убрать или заменить компонент, сначала сохраните или сбросьте правку цены.</span>}
        {edit && <button type="button" className="inline-flex items-center gap-1 hover:underline" onClick={removeEdit}><RotateCcw className="size-3" />Сбросить правку</button>}
      </div>}
    </div>;
  });
  const mixed = bases.size > 1 || bases.has('mixed');
  const total = mixed ? null : kitPrice(parts, prices);
  const invalidPrice = parts.some(({ itemId }) => changes[itemId] && changes[itemId].raw !== null && stockPrice(changes[itemId].raw!) === null);
  const dirty = !!custom || !!Object.keys(changes).length;
  const close = () => { if (busy.current) return; if (dirty) setDiscard(true); else onClose(); };
  const selectDay = (date: string) => {
    if (date === day || busy.current) return;
    if (dirty) {
      if (isIsoDate(date)) setNextDay(date);
    } else setDay(date);
  };
  const canSave = validDay && valid && !invalidPrice && (editing || edits.length > 0);
  async function save() {
    if (!canSave || busy.current) return;
    busy.current = true;
    setSaving(true);
    setError('');
    const body: CostEdit = { prices: edits, day };
    if (link && editing) body.recipe = { linkId: link.id, rev: link.rev, parts };
    else if (link) body.priceLink = { linkId: link.id, rev: link.rev };
    const result = await stockFetch<Saved>('/api/stock/costs', { method: 'POST', body: JSON.stringify(body) });
    setSaving(false);
    busy.current = false;
    if (!result.ok) return setError(result.error);
    const ops = result.data.warehouse;
    onSave('Сохранено с ' + dayText(day) + (ops?.delayed ? '. Сверка склада отложена, проверьте списания Ozon.' :
      ops && (ops.sales || ops.returns) ? `. Проведено списаний — ${ops.sales}, возвратов — ${ops.returns}.` : '.'));
  }
  const dates = new Set<string>(link?.recipes.map((r) => r.day) ?? []);
  for (const part of parts) for (const price of byId.get(part.itemId)?.prices ?? []) dates.add(price.day);
  return <Dialog open onOpenChange={(v) => { if (!v) close(); }}>
    <DialogContent className="max-h-[94dvh] w-[calc(100%-1rem)] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl p-0">
      <DialogHeader className="min-w-0 border-b px-4 py-4 pr-10 text-left">
        <DialogTitle>{link ? 'Состав и себестоимость' : 'Цена складского товара'}</DialogTitle>
        <DialogDescription className="line-clamp-2 break-words">{link ? link.offer + ' · ' + link.name : item?.sku + ' · ' + item?.name}</DialogDescription>
      </DialogHeader>
      <div inert={saving || discard} className="min-w-0 space-y-3 overflow-y-auto bg-muted/20 p-4">
        <PriceDay today={data.today} day={day} setDay={selectDay} locked={data.lockedThrough} />
        <p className="text-xs leading-5 text-muted-foreground">
          Цена относится к одной складской единице и применяется во всех комплектах до следующей записи. Проведённые списания сохраняют свою стоимость.
        </p>
        {item?.gap && <p className="text-xs text-amber-800 dark:text-amber-300">Для расчёта нужна цена на {dayText(item.gap)}.</p>}
        {!!link?.cost?.gaps.length && <p className="text-xs text-amber-800 dark:text-amber-300">
          Первая продажа без полной цены · {dayText(link.cost.gaps[0])}.
          {link.cost.gaps[0] < data.fromDate && ' Она относится к возврату или корректировке выбранного периода.'}
        </p>}
        {link?.cost?.conflict && <p className="text-xs text-amber-800 dark:text-amber-300">
          Проверьте исходное начисление и складской документ. Изменение цены не устранит расхождение в операции.
        </p>}
        {!!dates.size && <details className="rounded-md border bg-background text-xs">
          <summary className="cursor-pointer px-3 py-2 font-medium"><History className="mr-1 inline size-3.5" />История цен и состава</summary>
          <div className="max-h-44 divide-y overflow-auto px-3">{[...dates].sort().reverse().map((d) => {
            const composition = link && link.recipes.find((r) => r.day === d);
            const history = parts.flatMap((p) => {
              const i = byId.get(p.itemId);
              const v = i?.prices.find((price) => price.day === d);
              return v ? [(i?.sku || '') + ' · ' + (v.kopecks == null ? 'По поступлениям' : priceText(v.kopecks) + ' ' + dateLabel(v.basis))] : [];
            });
            return <div key={d} className="flex gap-2 py-2">
              <button type="button" className="self-start text-primary underline" onClick={() => selectDay(d)}>{dayText(d)}</button>
              <div className="min-w-0 break-words">{composition && <div>{composition.parts.map((p) => byId.get(p.itemId)?.sku + ' × ' + p.qty).join(' + ')}</div>}{history.join(' · ')}</div>
            </div>;
          })}</div>
        </details>}
        {controls}
        {link && <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={fields.length >= MAX_PARTS} onClick={() => setCustom([...fields, { itemId: '', qty: '1' }])}>
            <Plus />Компонент
          </Button>
          <Button size="sm" variant="ghost" disabled={fields.length >= MAX_PARTS} onClick={() => addItem((created) => {
            setExtra((prev) => [...prev, created]);
            if (fields.some((p) => !p.itemId)) {
              const index = fields.findIndex((p) => !p.itemId);
              setCustom(fields.map((p, i) => i === index ? { itemId: created.id, qty: '1' } : p));
            } else setCustom([...fields, { itemId: created.id, qty: '1' }]);
          })}><CirclePlus />Новый товар</Button>
        </div>}
        {!validDay && <p role="alert" className="text-xs text-destructive">Проверьте дату. День должен быть открыт и не позднее сегодняшнего.</p>}
        {!valid && <p role="alert" className="text-xs text-destructive">{link
          ? `Выберите разные товары и укажите целое количество от 1 до ${MAX_UNITS}.`
          : 'Товар недоступен. Закройте окно и обновите список.'}</p>}
        {editing && <p className="text-xs text-amber-700 dark:text-amber-300">Новый состав участвует в автоматической сверке продаж с выбранной даты{nextRecipe
          ? ' по ' + dayText(addDays(nextRecipe, -1)) + ' включительно' : ' и действует сегодня'}. Проверьте остатки.</p>}
      </div>
      {nextDay && <ConfirmPriceDate next={nextDay} absent={absent} cancel={() => setNextDay('')} accept={() => {
        if (!editing) setCustom(null);
        setDay(nextDay); setNextDay(''); setError('');
      }} />}
      <DialogFooter className="block min-w-0 border-t p-4 sm:block sm:space-x-0">
        {error && <p role="alert" className="mb-2 text-sm text-destructive">{error}</p>}
        {discard ? <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span>Закрыть без сохранения правок?</span>
          <div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => setDiscard(false)}>Продолжить</Button>
            <Button size="sm" variant="destructive" onClick={onClose}>Закрыть</Button></div>
        </div> : <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="flex items-center gap-1 text-xs text-muted-foreground"><Package className="size-3.5" />{link ? 'Стоимость одной продажи' : 'Цена единицы'}</span>
            <div className="text-lg font-semibold tabular-nums">{total == null ? (mixed ? 'Разная база НДС' : 'Не хватает цен') : priceText(total)}</div>
          </div>
          <div className="flex gap-2"><Button variant="outline" disabled={saving} onClick={close}>Отмена</Button>
            <Button disabled={saving || !canSave} onClick={save}>{saving ? 'Сохраняем…' : 'Сохранить'}</Button></div>
        </div>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
