// PURPOSE: Ввод документа склада — сценарий «Новая поставка за 30-60 секунд»
// (docs/STOCK_MODULE_DESIGN.md §5). Дата предзаполнена, поставщик — свободный
// текст с автокомплитом, строки добавляются Enter'ом.
//
// Деньги вводятся в РУБЛЯХ и уходят на сервер в КОПЕЙКАХ (×100) — конвертация
// одна, в rublesToKopecks, чтобы «19,90» не превратилось в 1989 копеек через float.
// Это относится и к превью «Итого»: оно считается ТЕМ ЖЕ парсером и в тех же
// копейках, что и payload. Отдельное выражение в превью означало бы, что «1 200»
// (обычная вставка из накладной) показывает 0 ₽, а документ проводится на 1200 ₽.
// Предпросмотр учитывает НДС и распределённую доставку тем же методом, что и сервер.
//
// Дата документа — календарный день Москвы (moscowDateString), потому что по
// MSC работает и фильтр ленты документов. Локальный getFullYear() дал бы
// пользователю в другой зоне документ, не попадающий в свой же период.

'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Loader2, Plus, Save, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { formatMoney, stockFetch } from './stock-api';
import { stockPrice, stockQuantity, validateStockDraft } from './document-input';

type Item = { id: string; sku: string; name: string; unit?: string; barcode?: string | null };

export function ItemPicker({ items, value, onChange, index, label = 'Товар' }: {
  items: Item[];
  value: string;
  onChange: (id: string) => void;
  index: number;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const selected = items.find(item => item.id === value);
  const query = search.trim().toLocaleLowerCase('ru-RU');
  const matches = !open ? [] : !query ? items : items.filter(item =>
    [item.name, item.sku, item.barcode].some(v => v?.toLocaleLowerCase('ru-RU').includes(query)));
  return (
    <Popover open={open} onOpenChange={v => { setOpen(v); setSearch(''); }}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`${label} в строке ${index + 1} · ${selected?.sku ?? 'Выберите товар'}`}
          className="flex h-8 w-full min-w-0 items-center gap-1 rounded-md border bg-background px-2 text-left text-sm focus-visible:ring-2">
          <span className="min-w-0 flex-1 truncate">{selected ? [selected.sku, selected.name].filter(Boolean).join(' · ') : 'Выберите товар'}</span>
          <ChevronDown className="h-4 w-4 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(24rem,90vw)] space-y-2 p-2">
        <Input placeholder="Название, артикул или штрихкод" aria-label="Поиск товара"
          value={search} onChange={e => setSearch(e.target.value)} />
        <div className="max-h-[min(16rem,42dvh)] space-y-1 overflow-y-auto">
          {matches.slice(0, 60).map(item => (
            <button key={item.id} type="button" aria-pressed={value === item.id}
              className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent"
              onClick={() => { onChange(item.id); setOpen(false); setSearch(''); }}>
              <span className="block break-words">{item.name || item.sku}</span>
              <span className="block break-all text-xs text-muted-foreground">{item.sku} · {item.unit || 'шт.'}</span>
            </button>
          ))}
          {!matches.length && <p className="p-2 text-xs text-muted-foreground">Товар не найден.</p>}
          {matches.length > 60 && <p className="p-2 text-xs text-muted-foreground">Первые 60 совпадений. Уточните поиск.</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}

type LineDraft = {
  key: string;
  itemId: string;
  qty: string;
  priceRub: string;
  isEstimated: boolean;
  expiresAt: string;
};

export type StockDocKindUi = 'purchase' | 'writeoff' | 'return_in';

const KIND_LABEL: Record<StockDocKindUi, string> = {
  purchase: 'Поступление',
  return_in: 'Ручной возврат на склад',
  writeoff: 'Списание',
};

const REASONS: Array<{ value: string; label: string }> = [
  { value: 'expired', label: 'Просрочка' },
  { value: 'damaged', label: 'Брак / повреждение' },
  { value: 'lost', label: 'Потеря' },
  { value: 'sample', label: 'Образец' },
  { value: 'mp_shortage', label: 'Недостача маркетплейса' },
];

/** Сегодня по календарю Москвы — той же зоне, в которой фильтруется лента. */
function todayIso(): string {
  return moscowDateString(new Date());
}

function newLine(): LineDraft {
  return {
    key: Math.random().toString(36).slice(2),
    itemId: '',
    qty: '1',
    priceRub: '',
    isEstimated: false,
    expiresAt: '',
  };
}

export function StockDocDialog({
  open,
  kind,
  onClose,
  onSaved,
  preselectItem,
}: {
  open: boolean;
  kind: StockDocKindUi;
  onClose: () => void;
  onSaved: (result?: import('./stock-api').StockSaved) => void;
  preselectItem?: Item;
}) {
  const [items, setItems] = useState<Item[]>([]);
  const [suppliers, setSuppliers] = useState<string[]>([]);
  const [docDate, setDocDate] = useState(todayIso());
  const [supplier, setSupplier] = useState('');
  const [docNumber, setDocNumber] = useState('');
  const [reason, setReason] = useState<string>('expired');
  const [extraRub, setExtraRub] = useState('');
  const [extraAlloc, setExtraAlloc] = useState<'by_value' | 'by_qty' | 'none'>('by_value');
  const [priceIncludesVat, setPriceIncludesVat] = useState(true);
  const [vatRateBp, setVatRateBp] = useState('0');
  const [lines, setLines] = useState<LineDraft[]>([newLine()]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const savingRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [retry, setRetry] = useState(0);
  const firstItem = useRef(preselectItem);
  firstItem.current = preselectItem;
  const selectedId = preselectItem?.id;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError(null);
    setLoadError('');
    setLoading(true);
    setDocDate(todayIso());
    setSupplier('');
    setDocNumber('');
    setReason('expired');
    setExtraRub('');
    setExtraAlloc('by_value');
    setPriceIncludesVat(true);
    setVatRateBp('0');
    setItems([]);
    setSuppliers([]);
    setLines([{ ...newLine(), itemId: selectedId ?? '' }]);
    const options = { signal: controller.signal, cache: 'no-store' as const };
    void stockFetch<{ items: Item[] }>('/api/stock/items?limit=2000', options).then(res => {
      if (controller.signal.aborted) return;
      setLoading(false);
      if (!res.ok) {
        setLoadError(res.error);
        return;
      }
      const selected = firstItem.current;
      const choices = res.data.items;
      setItems(selected && !choices.some(i => i.id === selected.id) ? [selected, ...choices] : choices);
    });
    if (kind !== 'writeoff') {
      void stockFetch<{ suppliers: string[] }>('/api/stock/docs?suppliers=1', options).then(res => {
        if (res.ok && !controller.signal.aborted) setSuppliers(res.data.suppliers);
      });
    }
    return () => controller.abort();
  }, [open, selectedId, kind, retry]);

  const today = todayIso();
  const draft = useMemo(() => validateStockDraft({
    kind, lines, docDate, today, extraRub, extraAlloc, priceIncludesVat, vatRateBp: Number(vatRateBp),
  }), [kind, lines, docDate, today, extraRub, extraAlloc, priceIncludesVat, vatRateBp]);
  const canSave = draft.ok && !loading && !loadError && items.length > 0;

  function updateLine(key: string, patch: Partial<LineDraft>) {
    setError(null);
    setLines(current => current.map(line => line.key === key ? { ...line, ...patch } : line));
  }

  async function submit(post: boolean) {
    if (!draft.ok || !canSave || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    const res = await stockFetch<import('./stock-api').StockSaved>(
      '/api/stock/docs',
      {
        method: 'POST',
        body: JSON.stringify({
          kind,
          docDate,
          supplier: supplier.trim(),
          docNumber: docNumber.trim() || null,
          priceIncludesVat,
          extraCostKopecks: draft.extraCostKopecks,
          extraAlloc,
          reason: kind === 'writeoff' ? reason : null,
          lines: draft.lines,
          post,
        }),
      },
    );
    savingRef.current = false;
    setSaving(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    onSaved(res.data);
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={o => { if (!o && !savingRef.current) onClose(); }}>
      <DialogContent className="flex max-h-[94dvh] w-[calc(100%_-_1rem)] max-w-4xl flex-col overflow-y-auto p-3 sm:p-5">
        <DialogHeader className="shrink-0 pr-6 text-left">
          <DialogTitle>{KIND_LABEL[kind]}</DialogTitle>
          <DialogDescription>
            {kind === 'purchase'
              ? 'Укажите количество на своём складе и цену за единицу по накладной. Для бесплатной партии введите 0.'
              : kind === 'writeoff'
                ? 'Стоимость списания учитывается отдельно в потерях.'
                : 'Для возвратов вне Ozon. Полученные возвраты FBS обрабатываются автоматически. Проверьте спорные случаи в разделе «Списания Ozon», чтобы не учесть товар дважды.'}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-36 min-w-0 overflow-y-auto overscroll-contain">
        <fieldset className="min-w-0 space-y-3 p-1" disabled={saving}>
          {loadError && (
            <Alert variant="destructive"><AlertDescription>
              {loadError} <Button size="sm" variant="outline" onClick={() => setRetry(n => n + 1)}>Повторить</Button>
            </AlertDescription></Alert>
          )}
          {loading && <p role="status" className="text-sm text-muted-foreground">Загрузка товаров…</p>}
          {!loading && !loadError && !items.length && (
            <p role="status" className="text-sm">Сначала добавьте товары в номенклатуру.</p>
          )}
          {items.length >= 2000 && <p className="text-xs text-muted-foreground">Загружены первые 2 000 товаров.</p>}
          <div className="grid min-w-0 grid-cols-1 gap-2 min-[430px]:grid-cols-2 md:grid-cols-4">
            <label className="min-w-0 space-y-1">
              <span className="text-[11px] text-muted-foreground">Дата операции (МСК)</span>
              <Input
                type="date" max={today}
                value={docDate}
                onChange={(e) => setDocDate(e.target.value)}
              />
            </label>
            {kind !== 'writeoff' && (
              <>
                <label className="min-w-0 space-y-1">
                  <span className="text-[11px] text-muted-foreground">Поставщик</span>
                  <Input
                    list="stock-suppliers" maxLength={200}
                    value={supplier}
                    onChange={(e) => setSupplier(e.target.value)}
                    placeholder="ООО «Поставщик»"
                  />
                  <datalist id="stock-suppliers">
                    {suppliers.map((s) => (
                      <option key={s} value={s} />
                    ))}
                  </datalist>
                </label>
                <label className="min-w-0 space-y-1">
                  <span className="text-[11px] text-muted-foreground">Накладная №</span>
                  <Input
                    value={docNumber} maxLength={80}
                    onChange={(e) => setDocNumber(e.target.value)}
                    placeholder="УПД-123"
                  />
                </label>
                <label className="min-w-0 space-y-1">
                  <span className="text-[11px] text-muted-foreground">Ставка НДС</span>
                  <Select value={vatRateBp} onValueChange={setVatRateBp}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="0">Без НДС</SelectItem>
                      <SelectItem value="500">5 %</SelectItem>
                      <SelectItem value="700">7 %</SelectItem>
                      <SelectItem value="1000">10 %</SelectItem>
                      <SelectItem value="2000">20 %</SelectItem>
                      <SelectItem value="2200">22 %</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
              </>
            )}
            {kind === 'writeoff' && (
              <label className="min-w-0 space-y-1">
                <span className="text-[11px] text-muted-foreground">Причина</span>
                <Select value={reason} onValueChange={setReason}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {REASONS.map((r) => (
                      <SelectItem key={r.value} value={r.value}>
                        {r.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            )}
          </div>

          <div className="min-w-0 divide-y rounded-md border">
            {lines.map((line, index) => {
              const item = items.find(i => i.id === line.itemId);
              const unit = item?.unit || 'шт.';
              return (
                <fieldset key={line.key} className="min-w-0 space-y-1.5 p-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <ItemPicker items={items} value={line.itemId} index={index}
                        onChange={id => {
                          if (id !== line.itemId) updateLine(line.key, {
                            itemId: id, priceRub: '', isEstimated: false, expiresAt: '',
                          });
                        }} />
                    </div>
                    <Button size="sm" variant="ghost" aria-label={`Удалить строку ${index + 1}`}
                      onClick={() => setLines(current => current.length === 1 ? [newLine()] : current.filter(l => l.key !== line.key))}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                  <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-4">
                    <label className="min-w-0 space-y-1">
                      <span>Количество, {unit}</span>
                      <Input inputMode="numeric" value={line.qty} maxLength={18} aria-invalid={stockQuantity(line.qty) === null}
                        onChange={e => updateLine(line.key, { qty: e.target.value })} />
                    </label>
                    {kind !== 'writeoff' && (
                      <>
                        <label className="min-w-0 space-y-1">
                          <span>Цена за {unit}, ₽</span>
                          <Input inputMode="decimal" value={line.priceRub} maxLength={28}
                            placeholder="Укажите цену" aria-invalid={!!line.itemId && stockPrice(line.priceRub) === null}
                            onKeyDown={e => {
                              if (e.key === 'Enter' && index === lines.length - 1 && draft.ok && lines.length < 1000) {
                                e.preventDefault();
                                setLines(current => [...current, newLine()]);
                              }
                            }}
                            onChange={e => updateLine(line.key, { priceRub: e.target.value })} />
                        </label>
                        <label className="min-w-0 space-y-1">
                          <span>Годен до</span>
                          <Input type="date" className="min-w-0 px-1 text-xs" value={line.expiresAt}
                            onChange={e => updateLine(line.key, { expiresAt: e.target.value })} />
                        </label>
                        <label className="flex min-h-8 items-center gap-1.5">
                          <input type="checkbox" checked={line.isEstimated} className="h-4 w-4"
                            onChange={e => updateLine(line.key, { isEstimated: e.target.checked })} />
                          Оценочно
                        </label>
                      </>
                    )}
                  </div>
                  {!draft.ok && draft.index === index && (
                    <p className="text-xs text-amber-700 dark:text-amber-400">{draft.error}</p>
                  )}
                </fieldset>
              );
            })}
          </div>

          <div className="flex flex-wrap items-end justify-between gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={lines.length >= 1000}
              onClick={() => setLines((prev) => [...prev, newLine()])}
            >
              <Plus className="h-3.5 w-3.5" /> Строка
            </Button>

            {kind === 'purchase' && (
              <div className="flex flex-wrap items-end gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">Доставка, ₽</span>
                  <Input
                    inputMode="decimal"
                    value={extraRub} maxLength={28}
                    onChange={(e) => setExtraRub(e.target.value)}
                    className="w-28"
                    placeholder="0"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">Разнести</span>
                  <Select
                    value={extraAlloc}
                    onValueChange={(v) => setExtraAlloc(v as typeof extraAlloc)}
                  >
                    <SelectTrigger className="w-40">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="by_value">По стоимости</SelectItem>
                      <SelectItem value="by_qty">По количеству</SelectItem>
                      <SelectItem value="none">Не разносить</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
                <label className="flex items-center gap-1.5 pb-2 text-[11px] text-muted-foreground">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-primary"
                    checked={priceIncludesVat}
                    onChange={(e) => setPriceIncludesVat(e.target.checked)}
                  />
                  Цены с НДС
                </label>
              </div>
            )}
          </div>

          {draft.ok && kind !== 'writeoff' && (
            <div className="space-y-1 text-right text-sm font-medium tabular-nums">
              <p>{Number(vatRateBp) > 0 ? 'Сумма с НДС' : 'Сумма'} · {formatMoney(draft.totalKopecks, true)} ₽</p>
              {draft.vatKopecks > 0 && (
                <p className="text-xs font-normal text-muted-foreground">В том числе НДС · {formatMoney(draft.vatKopecks, true)} ₽</p>
              )}
              {draft.extraCostKopecks > 0 && (
                <p className="text-xs font-normal text-muted-foreground">
                  Доставка {extraAlloc === 'none' ? 'отдельно' : 'включена'} · {formatMoney(draft.extraCostKopecks, true)} ₽
                </p>
              )}
            </div>
          )}
        </fieldset>
        </div>

        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        {!draft.ok && !loading && !loadError && !!items.length && (
          <p aria-live="polite" className="text-xs text-muted-foreground">
            {draft.index >= 0 && `Строка ${draft.index + 1}. `}{draft.error}
          </p>
        )}
        <DialogFooter className="shrink-0 gap-2 sm:space-x-0">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Отмена
          </Button>
          <Button variant="outline" onClick={() => submit(false)} disabled={saving || !canSave}>
            Черновик
          </Button>
          <Button onClick={() => submit(true)} disabled={saving || !canSave}>
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            Провести
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
