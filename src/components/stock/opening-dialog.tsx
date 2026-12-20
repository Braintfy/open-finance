// PURPOSE: Record a first dated balance per own-warehouse item. Ozon stock is reference only.
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ClipboardList, Loader2, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { formatMoney, kopecksToRublesInput, stockFetch } from './stock-api';
import { StockDocDialog } from './stock-doc-dialog';
import { stockPrice, stockQuantity, validateStockDraft } from './document-input';

type TemplateRow = {
  itemId: string;
  sku: string;
  name: string;
  brand: string | null;
  unit: string;
  ledgerQty: number;
  ozonQty: number;
  start: string | null;
  suggestedCostKopecks: number | null;
};

type Draft = { qty: string; priceRub: string; isEstimated: boolean };
const blank: Draft = { qty: '', priceRub: '', isEstimated: false };
const dateText = (date: string) => date.split('-').reverse().join('.');
const todayIso = () => moscowDateString(new Date());

export function OpeningDialog({ open, onClose, onSaved, preselectItemId }: {
  open: boolean;
  onClose: () => void;
  onSaved: (result?: import('./stock-api').StockSaved) => void;
  preselectItemId?: string;
}) {
  const [rows, setRows] = useState<TemplateRow[]>([]);
  const [draft, setDraft] = useState<Record<string, Draft>>({});
  const [docDate, setDocDate] = useState(todayIso);
  const [hintDate, setHintDate] = useState(todayIso);
  const [search, setSearch] = useState('');
  const [focusId, setFocusId] = useState('');
  const [shown, setShown] = useState(50);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [purchase, setPurchase] = useState<TemplateRow | null>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setDocDate(todayIso());
    setHintDate(todayIso());
    setRows([]);
    setDraft({});
    setSearch('');
    setFocusId(preselectItemId ?? '');
    setShown(50);
    setError('');
    setPurchase(null);
    void stockFetch<{ rows: TemplateRow[] }>('/api/stock/import?mode=opening', {
      signal: controller.signal, cache: 'no-store',
    }).then(res => {
      if (controller.signal.aborted) return;
      setLoading(false);
      if (!res.ok) setError(res.error);
      else if (!Array.isArray(res.data.rows) || res.data.rows.some(row => row.start === undefined)) {
        setError('Не удалось проверить даты начала учёта. Обновите список.');
      } else setRows(res.data.rows);
    });
    return () => controller.abort();
  }, [open, preselectItemId, revision]);

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (focusId) return rows.filter(row => row.itemId === focusId);
    return query ? rows.filter(row => [row.sku, row.name, row.brand].some(x => x?.toLowerCase().includes(query))) : rows;
  }, [rows, search, focusId]);

  const entries = useMemo(() => rows.filter(row => draft[row.itemId]).map(row => ({
    ...draft[row.itemId], itemId: row.itemId, start: row.start,
  })), [rows, draft]);
  const validation = validateStockDraft({ kind: 'opening', docDate, today: todayIso(), lines: entries });
  const invalidId = !validation.ok ? entries[validation.index]?.itemId : undefined;
  const invalid = invalidId ? rows.find(r => r.itemId === invalidId) : undefined;
  const edited = entries.some(line => line.qty.trim() || line.priceRub.trim());
  const visibleIds = new Set(visible.slice(0, shown).map(row => row.itemId));
  const hidden = validation.ok ? validation.lines.filter(line => !visibleIds.has(line.itemId)).length : 0;

  function update(itemId: string, patch: Partial<Draft>) {
    setDraft(current => ({ ...current, [itemId]: { ...(current[itemId] ?? blank), ...patch } }));
    setError('');
  }

  async function save() {
    if (!validation.ok || savingRef.current || loading) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    const res = await stockFetch<import('./stock-api').StockSaved>('/api/stock/docs', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'opening', docDate, supplier: '', comment: 'Стартовые остатки',
        lines: validation.lines, post: true,
      }),
    });
    setSaving(false);
    savingRef.current = false;
    if (!res.ok) {
      setError(res.error);
      return;
    }
    onSaved(res.data);
    onClose();
  }

  if (purchase && open) {
    return <StockDocDialog open kind="purchase"
      preselectItem={{ id: purchase.itemId, name: purchase.name, sku: purchase.sku, unit: purchase.unit }}
      onSaved={(result) => { onSaved(result); onClose(); }} onClose={() => setPurchase(null)} />;
  }

  return (
    <Dialog open={open} onOpenChange={value => { if (!value && !savingRef.current) onClose(); }}>
      <DialogContent className="flex max-h-[94dvh] w-[calc(100%_-_1rem)] max-w-4xl flex-col gap-3 overflow-y-auto p-3 sm:p-5">
        <DialogHeader className="pr-6 text-left">
          <DialogTitle className="flex items-center gap-2">
            <ClipboardList className="h-4 w-4 shrink-0" /> Стартовые остатки
          </DialogTitle>
          <DialogDescription className="text-xs">
            Укажите свой остаток на утро выбранного дня. Продажи этого дня спишутся автоматически.
            FBO хранится на Ozon. Доступное количество FBS может отличаться от вашего фактического запаса.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 space-y-1 text-xs">
            <span>Дата начала учёта (МСК)</span>
            <Input type="date" value={docDate} max={todayIso()} disabled={saving}
              onChange={e => setDocDate(e.target.value)} />
          </label>
          <Input placeholder="Название, артикул или бренд" aria-label="Поиск товара"
            value={search} disabled={saving}
            onChange={e => { setFocusId(''); setSearch(e.target.value); setShown(50); }}
            className="min-w-40 flex-1" />
          {(focusId || search) && (
            <Button size="sm" variant="outline" onClick={() => { setFocusId(''); setSearch(''); setShown(50); }}>
              Все товары
            </Button>
          )}
        </div>

        <div className="min-h-32 divide-y overflow-y-auto rounded-md border">
          {loading ? (
            <p role="status" className="flex items-center gap-2 p-4 text-sm"><Loader2 className="h-4 w-4 animate-spin" /> Готовим список…</p>
          ) : !visible.length ? (
            <div className="p-4 text-sm text-muted-foreground">
              {error ? <Button size="sm" variant="outline" onClick={() => setRevision(v => v + 1)}>Обновить список</Button>
                : search || focusId ? 'Товар не найден. Проверьте поиск или откройте весь список.'
                : 'Сначала добавьте товары в номенклатуру.'}
            </div>
          ) : visible.slice(0, shown).map(row => {
            const id = row.itemId;
            const d = draft[id] ?? blank;
            const unit = row.unit || 'шт.';
            const hint = row.suggestedCostKopecks;
            const title = row.name || row.sku;
            return (
              <section key={id} aria-label={title}
                className="grid min-w-0 items-center gap-2 p-3 text-xs md:grid-cols-[minmax(0,1fr)_23rem]">
                <div className="min-w-0 space-y-1">
                  <div className="break-words text-sm font-medium">{title}</div>
                  <div className="break-all text-muted-foreground">{row.sku}</div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums text-muted-foreground">
                    <span>Свой склад сейчас · {row.ledgerQty.toLocaleString('ru-RU')} {unit}</span>
                    <span>Ozon FBO · {row.ozonQty.toLocaleString('ru-RU')} {unit}</span>
                  </div>
                </div>
                {row.start !== null ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>Учёт начат {dateText(row.start)}</span>
                    <Button variant="outline" size="sm" disabled={saving || edited}
                      onClick={() => setPurchase(row)}>Новое поступление</Button>
                    {edited && <span className="text-muted-foreground">Сначала завершите ввод стартовых остатков.</span>}
                  </div>
                ) : (
                  <div className="min-w-0 space-y-1.5">
                    <div className="grid grid-cols-2 items-end gap-2">
                      <label className="min-w-0 space-y-1">
                        <span>Свой склад, {unit}</span>
                        <Input inputMode="numeric" value={d.qty} maxLength={18} disabled={saving}
                          aria-invalid={!!d.qty && d.qty !== '0' && stockQuantity(d.qty) === null}
                          placeholder="Количество" onChange={e => update(id, { qty: e.target.value })} />
                      </label>
                      <label className="min-w-0 space-y-1">
                        <span>Цена за {unit}, ₽</span>
                        <Input inputMode="decimal" value={d.priceRub} maxLength={28} disabled={saving}
                          placeholder="Укажите цену"
                          aria-invalid={!!d.qty && d.qty !== '0' && stockPrice(d.priceRub) === null}
                          onChange={e => update(id, { priceRub: e.target.value })} />
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <label className="flex items-center gap-1.5">
                        <input type="checkbox" className="h-4 w-4" disabled={saving} checked={d.isEstimated}
                          onChange={e => update(id, { isEstimated: e.target.checked })} />
                        Оценочно
                      </label>
                      {hint != null && (
                        <button type="button" className="rounded text-left text-primary hover:underline focus-visible:ring-2"
                          disabled={saving} onClick={() => update(id, {
                            priceRub: kopecksToRublesInput(hint) || '0', isEstimated: d.isEstimated || hintDate !== docDate,
                          })}>
                          Взять {formatMoney(hint, true)} ₽ на {dateText(hintDate)}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </section>
            );
          })}
          {visible.length > shown && (
            <Button variant="ghost" className="w-full" onClick={() => setShown(n => n + 50)}>Показать ещё</Button>
          )}
        </div>

        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        {!loading && !!rows.length && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            {validation.ok ? (
              <>
                <span className="text-muted-foreground">
                  Строк к проведению · {validation.lines.length}
                  {hidden > 0 && ` (из них вне списка · ${hidden})`}
                </span>
                <span className="text-sm font-semibold tabular-nums">{formatMoney(validation.totalKopecks, true)} ₽</span>
              </>
            ) : (
              <p aria-live="polite" className={edited ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}>
                {invalid && (
                  <button type="button" className="mr-1 break-all underline" onClick={() => { setSearch(''); setFocusId(invalid.itemId); }}>
                    {invalid.sku || invalid.name}
                  </button>
                )}
                {validation.error}
              </p>
            )}
          </div>
        )}

        <DialogFooter className="gap-2 sm:space-x-0">
          <Button variant="ghost" disabled={saving} onClick={onClose}>Отмена</Button>
          <Button onClick={save} disabled={saving || loading || !validation.ok}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Провести остатки
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
