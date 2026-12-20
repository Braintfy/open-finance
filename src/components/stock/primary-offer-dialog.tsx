// PURPOSE: Let a manager choose the unique stock mapping for an Ozon SKU shared by multiple offers.
'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { CostView } from '@/lib/stock/cost-editor';
import { stockFetch, type StockSaved } from './stock-api';

type Link = CostView['links'][number];

export function PrimaryOfferDialog({ target, data, close, saved }: {
  target: Link; data: CostView; close: () => void; saved: (text: string) => void;
}) {
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const options = data.links.filter((l) => l.account === target.account && l.sku === target.sku);
  const active = options.find((l) => l.id === selected);
  const items = new Map(data.items.map((item) => [item.id, item]));
  const save = async () => {
    if (!active || busy) return;
    setBusy(true); setError('');
    const res = await stockFetch<Pick<StockSaved, 'warehouse'>>('/api/stock/costs', {
      method: 'POST', body: JSON.stringify({ action: 'chooseOffer', linkId: active.id, rev: active.rev }),
    });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    const sync = res.data.warehouse;
    const summary = sync?.delayed ? ' Сверка отложена. Проверьте «Списания Ozon».' :
      sync?.sales || sync?.returns ? ` Списаний — ${sync.sales}, возвратов — ${sync.returns}.` : '';
    saved('Основной артикул для SKU ' + active.sku + ' — ' + active.offer + '.' + summary);
  };
  return <Dialog open onOpenChange={(v) => { if (!v && !busy) close(); }}>
    <DialogContent className="max-h-[90dvh] w-[calc(100%-1rem)] overflow-y-auto rounded-xl sm:max-w-xl">
      <DialogHeader className="min-w-0 pr-6 text-left">
        <DialogTitle>Основной артикул для SKU {target.sku}</DialogTitle>
        <DialogDescription className="break-words">{target.shop} · У одного SKU несколько артикулов. Выберите действующий артикул из кабинета продавца.</DialogDescription>
      </DialogHeader>
      <fieldset disabled={busy} className="min-w-0 space-y-2">
        <legend className="sr-only">Артикул для списаний и себестоимости</legend>
        {options.map((l) => <label key={l.id} className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5">
          <input className="mt-1" type="radio" name="primary-offer" value={l.id} checked={selected === l.id}
            onChange={() => setSelected(l.id)} disabled={!items.get(l.itemId)?.active} />
          <span className="min-w-0 break-words"><strong>{l.offer}</strong>{l.primary && ' · выбран сейчас'}
            <span className="block">{l.name}</span>
            <span className="block text-xs text-muted-foreground">На складе · {items.get(l.itemId)?.sku} · {l.qty} шт.</span>
          </span>
        </label>)}
      </fieldset>
      <p className="text-xs leading-5 text-muted-foreground">Обе карточки сохранятся. Выбранная привязка будет использоваться для расчёта себестоимости и сверки FBS. Если уже введены остатки, подходящие продажи спишутся сразу. После списания смена артикула блокируется.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="gap-2">
        <Button variant="outline" disabled={busy} onClick={close}>Отмена</Button>
        <Button disabled={busy || !active || active.primary} onClick={save}>{busy ? 'Сохраняем…' : 'Выбрать и сверить'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
