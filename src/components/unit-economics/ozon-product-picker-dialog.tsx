// PURPOSE: Диалог выбора одного товара из синхронизированных Ozon-товаров.
// Используется в unit-ozon-calculator: после Sync пользователь подбирает
// конкретный article и автозаполняет inputs (price, cost, volumeL).
//
// Источник данных: GET /api/unit-economics/products?marketplace=ozon.

'use client';

import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import type { SyncOzonProduct } from './ozon-sync-diff';

type Product = SyncOzonProduct & { costSource?: string };

export function OzonProductPickerDialog({
  open,
  accountId,
  onClose,
  onPick,
}: {
  open: boolean;
  accountId?: string | null;
  onClose: () => void;
  onPick: (p: Product) => void;
}) {
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');

  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) {
      setProducts([]);
      setQuery('');
      return;
    }
    const controller = new AbortController();
    const params = new URLSearchParams({ marketplace: 'ozon', limit: '100', q: query.trim() });
    if (accountId) params.set('accountId', accountId);
    setLoading(true);
    setError(false);
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch('/api/unit-economics/products?' + params, {
          signal: controller.signal, cache: 'no-store',
        });
        const data = await response.json();
        if (!response.ok || !data.ok || !Array.isArray(data.products)) throw new Error('No products');
        if (controller.signal.aborted) return;
        setProducts(data.products);
        setHasMore(data.hasMore);
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, query.trim() ? 200 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [open, query, accountId]);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[94dvh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Выбрать товар из Ozon</DialogTitle>
          <DialogDescription>
            Цена, скидка и себестоимость берутся из каталога. Пропущенные цены нужно ввести.
            Проверьте объём и комиссию. Если их нет в каталоге, используются настройки по умолчанию.
            Привязанные поля сохраняются.
          </DialogDescription>
        </DialogHeader>

        <div className="relative">
          <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            placeholder="Артикул, SKU или название"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="pl-7"
            autoFocus
          />
        </div>

        <div className="max-h-[420px] divide-y divide-border/60 overflow-y-auto rounded border bg-card">
          {loading ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              Загрузка…
            </div>
          ) : error ? (
            <p role="alert" className="p-3 text-sm text-destructive">Не удалось загрузить каталог.</p>
          ) : products.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              {!query.trim()
                ? 'Нет синхронизированных товаров. Запустите «Загрузить из Ozon».'
                : 'Ничего не найдено.'}
            </div>
          ) : (
            products.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => onPick(p)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/40"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium">
                    {p.name || '(без названия)'}
                  </div>
                  <div className="break-words text-[11px] text-muted-foreground">
                    {p.article ?? '—'} · {p.priceKopecks > 0 ? `${(p.priceKopecks / 100).toLocaleString('ru-RU')} ₽` : 'Нет цены'} ·{' '}
                    Остаток {p.stockMarketplace + p.stockOwn} · {p.costKopecks > 0
                      ? `Себестоимость ${(p.costKopecks / 100).toLocaleString('ru-RU')} ₽ (${p.costSource === 'inventory' ? 'склад' : 'вручную'})`
                      : 'Нет себестоимости'}
                  </div>
                </div>
              </button>
            ))
          )}
        </div>

        {!loading && !error && hasMore && <p className="text-xs text-muted-foreground">Первые 100 совпадений. Уточните поиск.</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Закрыть
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
