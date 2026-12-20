// PURPOSE: Explicitly review warehouse cost changes before switching selected unit cards.
'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, Scale } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { CostSource, WritebackPreviewRow as Row } from '@/lib/stock/writeback';
import { formatMoney, stockFetch } from './stock-api';

const endpoint = '/api/stock/writeback';
const maxSelected = 5000;
const step = 100;
const normalize = (text: string) => text.trim().toLowerCase().replaceAll('ё', 'е');
const amount = (kopecks: number) => Number.isSafeInteger(kopecks) && kopecks > 0 ? formatMoney(kopecks, true) + ' ₽' : '—';

function canSwitch(row: Row, target: CostSource) {
  if (target === 'manual') return row.costSource === 'inventory';
  return row.costSource === 'manual' && row.noCost === false && row.costBasisMixed === false &&
    Number.isSafeInteger(row.nextCostKopecks) && row.nextCostKopecks > 0 && row.nextCostKopecks <= 2_147_483_647;
}

function samePreview(row: Row, fresh: Row | undefined, target: CostSource) {
  return !!fresh && canSwitch(fresh, target) && row.unitProductId === fresh.unitProductId &&
    !!row.revision && row.revision === fresh.revision;
}

async function preview(signal?: AbortSignal) {
  const res = await stockFetch<{ rows: Row[] }>(endpoint, { signal, cache: 'no-store' });
  if (!res.ok) return res;
  const rows = res.data?.rows;
  if (!Array.isArray(rows) || new Set(rows.map((r) => r?.unitProductId)).size !== rows.length ||
      rows.some((r) => !r?.unitProductId || (r.costSource !== 'manual' && r.costSource !== 'inventory'))) {
    return { ok: false as const, error: 'Не удалось проверить список карточек.' };
  }
  return { ok: true as const, rows };
}

type Props = { open: boolean; onClose: () => void; onDone: () => void };

export function CostSourceDialog({ open, ...props }: Props) {
  // Mount a fresh selection on each open, including when the parent keeps the dialog mounted.
  return open ? <CostSourceForm {...props} /> : null;
}

function CostSourceForm({ onClose, onDone }: Omit<Props, 'open'>) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState<CostSource>('inventory');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(step);
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const busy = useRef(false);
  const mounted = useRef(false);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void preview(controller.signal).then((res) => {
      if (controller.signal.aborted) return;
      if (!res.ok) return setError(res.error);
      setRows(res.rows);
      if (res.rows.length && res.rows.every((r) => r.costSource === 'inventory')) setTarget('manual');
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [revision]);

  const inventory = target === 'inventory';
  const candidates = (rows ?? []).filter((r) => r.costSource !== target);
  const chosen = candidates.filter((r) => selected.has(r.unitProductId));
  const term = normalize(search);
  const filtered = review ? chosen : candidates.filter((r) => !term ||
    normalize([r.productName, r.article, r.itemSku, r.itemName, r.marketplace].join(' ')).includes(term));
  const visible = filtered.slice(0, limit);
  const outsideSearch = selected.size - filtered.filter((r) => selected.has(r.unitProductId)).length;
  const outsidePage = selected.size - outsideSearch - visible.filter((r) => selected.has(r.unitProductId)).length;
  const ready = chosen.length > 0 && chosen.length === selected.size && chosen.length <= maxSelected &&
    chosen.every((r) => canSwitch(r, target));
  const resetList = (next: boolean) => {
    setReview(next);
    setLimit(step);
    if (list.current) list.current.scrollTop = 0;
  };

  async function apply() {
    if (busy.current || !review || !ready) return;
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      // Re-read selected cards before saving. Never silently submit a revised price or missing link.
      const fresh = await preview();
      if (!mounted.current) return;
      if (!fresh.ok) return setError(fresh.error);
      const byId = new Map(fresh.rows.map((r) => [r.unitProductId, r]));
      const valid = chosen.filter((r) => samePreview(r, byId.get(r.unitProductId), target));
      if (valid.length !== chosen.length) {
        setRows(fresh.rows);
        setSelected(new Set(valid.map((r) => r.unitProductId)));
        resetList(false);
        setError('Данные изменились. Изменённые карточки сняты с выбора. Проверьте список ещё раз.');
        return;
      }
      const res = await stockFetch<{ switched: number }>(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          unitProductIds: chosen.map((r) => r.unitProductId), source: target,
          expected: chosen.map(({ unitProductId, revision }) => ({ unitProductId, revision })),
        }),
      });
      if (!mounted.current) return;
      if (!res.ok) return setError(res.error);
      if (res.data?.switched !== chosen.length) {
        setError('Обновлены не все карточки. Закройте окно и проверьте текущие цены.');
        return;
      }
      onDone();
      onClose();
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  return <Dialog open onOpenChange={(v) => { if (!v && !busy.current) onClose(); }}>
    <DialogContent
      className="grid h-[min(92dvh,760px)] w-[calc(100%-1rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl p-0 aria-busy:[&>button]:hidden"
      aria-busy={saving}
    >
      <DialogHeader className="min-w-0 border-b p-4 pr-10 text-left">
        <DialogTitle className="flex items-center gap-2">
          <Scale className="size-4 shrink-0" />{review ? 'Проверьте изменения' : 'Цены для юнит-экономики'}
        </DialogTitle>
        <DialogDescription>
          {inventory
            ? 'Склад заменит ручные цены в выбранных карточках и будет обновлять их автоматически. Прежние цены не сохранятся.'
            : 'Обновления со склада прекратятся. В карточках останется последняя складская цена. Прежняя ручная цена не восстановится.'}
        </DialogDescription>
      </DialogHeader>
      <div ref={list} className="min-w-0 overflow-y-auto">
        {!review && <div className="space-y-2 border-b p-3">
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1" role="group" aria-label="Новый источник себестоимости">
            {(['inventory', 'manual'] as const).map((source) => (
              <Button key={source} type="button" size="sm" className="h-auto min-h-8 whitespace-normal px-1"
                variant={source === target ? 'outline' : 'ghost'} aria-pressed={source === target}
                disabled={!rows || (!!selected.size && source !== target)}
                onClick={() => {
                  if (target === source) return;
                  setTarget(source); setSearch(''); setLimit(step); setError('');
                }}>
                {source === 'inventory' ? 'На складскую цену' : 'На ручной ввод'}
              </Button>
            ))}
          </div>
          <Input type="search" aria-label="Поиск карточек" placeholder="Артикул, название или SKU" value={search} disabled={!rows}
            onChange={(e) => { setSearch(e.target.value); setLimit(step); }} />
          {rows && <p className="text-xs text-muted-foreground">
            {inventory ? 'С ручной ценой' : 'Со складской ценой'} · {filtered.length} из {candidates.length}
            {!!selected.size && ' · Для смены источника сбросьте выбор.'}
          </p>}
        </div>}
        {!rows ? <div className="p-6 text-center text-sm text-muted-foreground">
          {error ? <Button variant="outline" onClick={() => { setError(''); setRevision((v) => v + 1); }}>Повторить загрузку</Button>
            : <span role="status"><Loader2 className="mr-2 inline size-4 animate-spin" />Проверяем цены…</span>}
        </div> : !filtered.length ? <div className="space-y-2 p-6 text-center text-sm text-muted-foreground">
          {term ? <>
            <p>Карточек по запросу нет.</p>
            <Button variant="outline" size="sm" onClick={() => setSearch('')}>Сбросить поиск</Button>
          </> : !rows.length ? 'Для расчёта свяжите карточки юнит-экономики с товарами склада.'
            : inventory ? 'Все привязанные карточки уже получают цены со склада.' : 'Складские цены пока не подключены.'}
        </div> : <div className="divide-y">
          {visible.map((r) => {
            const id = r.unitProductId;
            const checked = selected.has(id);
            const supported = canSwitch(r, target);
            const label = r.productName || r.article || r.itemSku;
            const reason = r.costBasisMixed ? 'Проверьте базу НДС компонентов.'
              : 'Для переключения нужны однозначная привязка и положительная цена склада.';
            return <label key={id} className={'flex min-w-0 items-start gap-3 px-4 py-3 text-sm ' +
              (review ? '' : supported ? 'cursor-pointer hover:bg-muted/40' : 'bg-muted/20')}>
              {!review && <input type="checkbox" aria-label={label} checked={checked}
                disabled={!supported || (!checked && selected.size >= maxSelected)}
                className="mt-1 size-4 shrink-0 accent-primary"
                onChange={() => {
                  setError('');
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (next.has(id)) next.delete(id);
                    else if (supported && next.size < maxSelected) next.add(id);
                    return next;
                  });
                }} />}
              <span className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="block font-medium">{label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {[r.marketplace, r.article, r.itemSku && 'Склад · ' + r.itemSku + (r.qtyPerUnit > 1 ? ' × ' + r.qtyPerUnit : '')].filter(Boolean).join(' · ')}
                  </span>
                  {!supported && <span className="mt-1 block text-xs text-amber-800 dark:text-amber-300">{reason}</span>}
                  {!inventory && !r.currentCostKopecks && <span className="mt-1 block text-xs text-amber-800 dark:text-amber-300">
                    Цены нет. После переключения укажите её вручную.
                  </span>}
                </span>
                <span className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 tabular-nums sm:justify-end sm:text-right">
                  <span><span className="block text-xs text-muted-foreground">Сейчас</span>{amount(r.currentCostKopecks)}</span>
                  <span><span className="block text-xs text-muted-foreground">{inventory ? 'Со склада' : 'Вручную'}</span>
                    <span className="font-medium">{!supported ? '—' : amount(inventory ? r.nextCostKopecks : r.currentCostKopecks)}</span>
                    {inventory && supported && r.deltaPct != null && <span className="block text-xs text-muted-foreground">
                      {r.deltaPct > 0 ? '+' : ''}{r.deltaPct.toLocaleString('ru-RU')}%
                    </span>}
                  </span>
                </span>
              </span>
            </label>;
          })}
          {visible.length < filtered.length && <div className="p-2 text-center">
            <Button size="sm" variant="outline" onClick={() => setLimit(limit + step)}>Показать ещё · осталось {filtered.length - limit}</Button>
          </div>}
        </div>}
      </div>
      <DialogFooter className="min-w-0 flex-col items-stretch gap-2 border-t p-3 sm:flex-col">
        {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
          <span role="status">Выбрано · {selected.size}
            {outsideSearch > 0 && <span className="text-amber-800 dark:text-amber-300"> · скрыто поиском {outsideSearch}</span>}
            {outsidePage > 0 && <span className="text-amber-800 dark:text-amber-300"> · за пределами списка {outsidePage}</span>}
            {selected.size >= maxSelected && ' · достигнут лимит за раз'}
          </span>
          {!review && !!selected.size && <Button size="sm" variant="link" onClick={() => { setSelected(new Set()); setError(''); }}>
            Сбросить выбор
          </Button>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {review ? <>
            <Button variant="outline" disabled={saving} onClick={() => { resetList(false); setError(''); }}>Назад</Button>
            <Button disabled={!ready || saving} onClick={apply}>
              {saving ? 'Сохраняем…' : inventory ? 'Применить цены склада' : 'Включить ручной ввод'}
            </Button>
          </> : <>
            <Button variant="outline" onClick={onClose}>Отмена</Button>
            <Button disabled={!ready} onClick={() => { resetList(true); setError(''); }}>Проверить выбор</Button>
          </>}
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
