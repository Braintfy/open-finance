// PURPOSE: Inventory and Ozon views of the same dated prices and physical components.
'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { costSearch, warehouseCostsHref, type CostQuery } from '@/lib/stock/cost-window';
import { CostPeriod, PeriodCost } from './cost-period';
import { Boxes, Check, ChevronRight, CirclePlus, ClipboardList, Link2, Package, RefreshCw, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { emitStockChanged } from '@/lib/blocks/use-stock-changed';
import type { CostView } from '@/lib/stock/cost-editor';
import { CostDialog, type EditTarget, type ViewItem } from './cost-dialog';
import { CreateStockItemDialog, PriceListDialog } from './price-list-dialog';
import { PrimaryOfferDialog } from './primary-offer-dialog';
import { MatchingDialog } from './matching-dialog';
import { OzonImportDialog } from './ozon-import-dialog';
import { CostSourceDialog } from './cost-source-dialog';
import { dayText, fieldClass, panelClass, priceText, Reading, useWarehouseData } from './warehouse-ui';

type Mode = 'ozon' | 'items';
type Filter = 'all' | 'missing' | 'kits' | 'sales' | 'opening' | 'ambiguous';
type Tool = 'prices' | 'matching' | 'import' | 'source';
type Response = { data: CostView; canEdit: boolean };
const kit = (r: CostView['links'][number]) => r.parts.length > 1 || (r.parts[0]?.qty ?? 0) > 1;
const normalize = (s: string) => s.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е');
const integers = new Intl.NumberFormat('ru-RU');
const badge = 'inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground';
const warning = 'text-amber-800 dark:text-amber-300';

export function CostsPanel({ query, scope, focus, openStock }: {
  query: string; scope: CostQuery; focus: boolean; openStock: (id: string) => void;
}) {
  const router = useRouter();
  const params = costSearch(scope);
  const { data: response, error, loading, refresh } = useWarehouseData<Response>(
    '/api/stock/costs' + (params.size ? '?' + params.toString() : ''), false, true);
  const [mode, setMode] = useState<Mode>('ozon');
  const [filter, setFilter] = useState<Filter>(focus ? 'missing' : (scope.month || scope.from) && !query ? 'sales' : 'all');
  const [search, setSearch] = useState(query);
  const [target, setTarget] = useState<EditTarget | null>(null);
  const [matchQuery, setMatchQuery] = useState('');
  const [duplicate, setDuplicate] = useState<CostView['links'][number] | null>(null);
  const [tool, setTool] = useState<Tool | null>(null);
  const [add, setAdd] = useState<{ done: (i: ViewItem) => void } | null>(null);
  const [message, setMessage] = useState('');
  const [limit, setLimit] = useState(50);
  if (!response) return <><Reading error={error} refresh={refresh} />
    {error && !!params.size && <Link className="block text-sm text-primary underline" href={warehouseCostsHref({})}>
      Открыть склад без фильтров
    </Link>}</>;
  const { data, canEdit } = response;
  const byId = new Map(data.items.map((item) => [item.id, item]));
  const active = data.items.filter((i) => i.active);
  const { shops, links, accountId, historical } = data;
  const navigate = (next: CostQuery) => router.replace(warehouseCostsHref(next, undefined, search || undefined), { scroll: false });
  const activity = (l: CostView['links'][number]) => historical ? !!l.cost : l.units > 0;
  const incompleteCost = (l: CostView['links'][number]) =>
    historical ? !!l.cost && l.cost.net == null : !l.shadowed && l.price.kopecks == null;
  const sold = links.filter(activity);
  const required = new Set(sold.flatMap((l) => l.parts.map((p) => p.itemId)));
  const priority = active.slice().sort((a, b) => Number(!!b.gap) - Number(!!a.gap) ||
    Number(required.has(b.id)) - Number(required.has(a.id)) || Number(!!a.current) - Number(!!b.current));
  const quotable = sold.filter((l) => l.price.kopecks != null);
  const missing = links.filter(incompleteCost);
  const ambiguous = links.filter((l) => l.ambiguous);
  const kits = links.filter(kit);
  const term = normalize(search);
  const match = (...values: (string | null | undefined)[]) => !term || normalize(values.join(' ')).includes(term);
  const matched = links.filter((l) => {
    if (filter === 'missing' && !incompleteCost(l)) return false;
    if (filter === 'sales' && !activity(l)) return false;
    if (filter === 'kits' && !kit(l)) return false;
    if (filter === 'ambiguous' && !l.ambiguous) return false;
    return match(l.name, l.offer, l.sku, ...l.parts.flatMap((p) => [byId.get(p.itemId)?.sku, byId.get(p.itemId)?.name]));
  });
  const needsPrice = (item: ViewItem) => historical ? !!item.gap : !item.current;
  const selected = priority.filter((i) => match(i.name, i.sku, i.brand) &&
    (filter !== 'missing' || needsPrice(i)) && (filter !== 'opening' || !i.start));
  const ozon = mode === 'ozon';
  const count = ozon ? matched.length : selected.length;
  const filters: Array<[Filter, string, number]> = ozon ? [
    ['all', 'Все', links.length], ['sales', historical ? 'Продажи и возвраты' : 'С продажами', sold.length],
    ['missing', historical ? 'Не рассчитано' : 'Без цены', missing.length],
    ['kits', 'Комплекты', kits.length], ['ambiguous', 'Проверить SKU', ambiguous.length],
  ] : [['all', 'Все', active.length], ['missing', historical ? 'Нужна цена за период' : 'Без цены', active.filter(needsPrice).length],
    ['opening', 'Без остатков на старте', active.filter((i) => !i.start).length]];
  const save = (text: string) => {
    setTool(null); setTarget(null); setDuplicate(null); setMessage(text); emitStockChanged();
  };
  const switchMode = (key: Mode) => {
    setMode(key); setFilter(key === 'ozon' && historical ? 'sales' : 'all'); setLimit(50); setSearch('');
  };
  const openOffer = (link: CostView['links'][number]) => {
    if (link.duplicate && (link.ambiguous || link.shadowed)) setDuplicate(link);
    else if (link.ambiguous) {
      setMatchQuery(link.offer);
      setTool('matching');
    } else setTarget({ link });
  };
  return <section className="min-w-0 space-y-3" aria-label="Себестоимость и комплекты">
    {error && <p role="alert" className="rounded-lg bg-amber-500/10 p-3 text-sm">
      Данные обновить не удалось. Показана предыдущая загрузка. {error}
      <Button size="sm" variant="link" disabled={loading} onClick={refresh}>Повторить</Button>
    </p>}
    <div className={panelClass + ' grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center'}>
      <CostPeriod data={data} sales={sold.length} priced={quotable.length}
        select={(month) => navigate({ month: month || undefined, accountId: scope.accountId })} />
      {canEdit && <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setAdd({ done: (i) => {
          switchMode('items');
          setMessage(`Товар ${i.sku} добавлен на склад.`);
          setSearch(i.sku);
          setTarget({ item: i });
        } })}>
          <CirclePlus />Новый товар
        </Button>
        <Button size="sm" onClick={() => setTool('prices')} disabled={!active.length}><ClipboardList />Ввести цены списком</Button>
      </div>}
    </div>
    {message && <div role="status" className="flex items-center gap-2 rounded-lg bg-emerald-500/10 px-3 py-2 text-sm">
      <Check className="size-4 text-emerald-700" /><span className="flex-1">{message}</span>
      <button type="button" aria-label="Скрыть сообщение" onClick={() => setMessage('')}><X className="size-4" /></button>
    </div>}
    <div className={panelClass}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
        <div className="flex max-w-full gap-1 rounded-lg bg-muted p-1">
          {([['ozon', 'Карточки Ozon'], ['items', 'Товары склада']] as const).map(([key, text]) => (
            <button key={key} type="button" aria-pressed={mode === key} onClick={() => switchMode(key)}
              className={'rounded-md px-2.5 py-1.5 text-xs font-medium sm:text-sm ' + (mode === key ? 'bg-background shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
              {text}
            </button>
          ))}
        </div>
        <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto sm:min-w-72 sm:flex-1">
          {ozon && shops.length > 1 && <select className={fieldClass + ' max-w-52'} value={accountId ?? ''} aria-label="Магазин для цен"
            onChange={(e) => navigate({ ...scope, accountId: e.target.value || undefined })}>
            <option value="">Все магазины</option>{shops.map(({ id, name }) => <option key={id} value={id}>{name || 'Ozon'}</option>)}
          </select>}
          <label className="relative min-w-40 flex-1 sm:max-w-sm">
            <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input type="search" className="pl-9" aria-label="Поиск на складе" placeholder="Название, артикул, SKU" value={search}
              onChange={(e) => { setSearch(e.target.value); setLimit(50); }} />
          </label>
          <Button size="icon" variant="outline" aria-label="Обновить цены" disabled={loading} onClick={refresh}>
            <RefreshCw className={loading ? 'animate-spin' : ''} />
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5 border-b px-3 py-2.5">
        {filters.map(([key, label, n]) => <button key={key} type="button" aria-pressed={key === filter}
          className={'rounded-full border px-2.5 py-1 text-xs ' + (key === filter ? 'border-primary/50 bg-primary/5 font-medium text-primary' :
            'border-transparent bg-muted/70 hover:bg-muted')}
          onClick={() => { setFilter(key); setLimit(50); }}>{label} <span className="ml-1 tabular-nums opacity-80">{n}</span></button>)}
      </div>
      <div className="hidden grid-cols-[minmax(0,1.7fr)_minmax(0,1.25fr)_minmax(0,0.9fr)_minmax(0,1fr)_130px] items-center gap-4 border-b bg-muted/30 px-4 py-2.5 text-xs font-medium text-muted-foreground lg:grid">
        <div>{ozon ? 'Карточка и SKU' : 'Складской товар'}</div><div>{ozon ? 'Состав на продажу' : 'Начало учёта'}</div>
        <div className="text-right">{ozon ? 'Продано, шт.' : 'Свой остаток'}</div><div className="text-right">{ozon && historical ? 'Затраты за период' : 'Стоимость сейчас'}</div><div />
      </div>
      {ozon ? matched.slice(0, limit).map((l) => {
        const incomplete = l.parts.filter((p) => !byId.get(p.itemId)?.start);
        return <article key={l.id} className="grid min-w-0 grid-cols-2 items-center gap-2 border-b px-4 py-3 text-sm last:border-0 hover:bg-muted/20 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1.25fr)_minmax(0,0.9fr)_minmax(0,1fr)_130px] lg:gap-4">
          <div className="col-span-2 min-w-0 lg:col-span-1">
            <h3 className="line-clamp-2 break-words font-medium">{l.name || l.offer}</h3>
            <p className="mt-1 break-words text-xs text-muted-foreground">{l.offer} · SKU {l.sku ?? '—'}{shops.length > 1 && <> · {l.shop}</>}</p>
          </div>
          <div className="col-span-2 min-w-0 text-xs lg:col-span-1">
            {l.shadowed ? <span className="text-muted-foreground">Продажи учтены по основному артикулу</span> :
              l.ambiguous ? <span className={warning}>Нужна проверка SKU</span> :
              <><div className="flex items-start gap-1.5">
                {kit(l) ? <Boxes className="size-4 shrink-0 text-primary" /> : <Package className="size-4 shrink-0 text-muted-foreground" />}
                <span className="break-words">{l.parts.slice(0, 3).map((p) => (byId.get(p.itemId)?.sku || '?') + ' × ' + p.qty).join(' + ')}
                  {l.parts.length > 3 && ' + ещё ' + (l.parts.length - 3)}</span>
              </div>
              <p className="mt-1 text-muted-foreground">{historical ? 'Состав на ' + dayText(l.day) :
                incomplete.length ? 'Нет начальных остатков' : 'Можно собрать · ' + integers.format(l.available)}</p></>}
          </div>
          <div className="text-xs tabular-nums text-muted-foreground lg:text-right">
            <span className="lg:hidden">Продано · </span>
            <span className="font-medium text-foreground">{l.ambiguous || l.shadowed || !data.salesDays ? '—' : integers.format(l.units)}</span>
            {historical && !!l.returnedUnits && <div>Возвращено · {l.returnedUnits}</div>}
            {l.paidKopecks !== 0 && <div className="mt-0.5">{priceText(l.paidKopecks)}</div>}
          </div>
          <div className="text-right font-medium tabular-nums">
            {historical ? <PeriodCost link={l} /> : l.shadowed ? '—' : l.price.kopecks != null ? priceText(l.price.kopecks) : <span className={warning + ' text-xs'}>{l.price.mixed ? 'Проверить НДС' : 'Нет цены'}</span>}
            {!historical && l.price.estimated && <div className="text-xs font-normal text-muted-foreground">По поступлениям</div>}
          </div>
          {canEdit && <Button size="sm" variant={l.price.kopecks != null ? 'ghost' : 'outline'} className="col-span-2 justify-between lg:col-span-1"
            onClick={() => openOffer(l)}>
            {l.shadowed ? 'Основной' : l.duplicate && l.ambiguous ? 'Выбрать' : l.ambiguous ? 'Привязки' : l.price.kopecks != null ? 'Изменить' : 'Заполнить'}<ChevronRight />
          </Button>}
        </article>;
      }) : selected.slice(0, limit).map((i) => (
        <article key={i.id} className="grid min-w-0 grid-cols-2 items-center gap-2 border-b px-4 py-3 text-sm last:border-0 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1.25fr)_minmax(0,0.9fr)_minmax(0,1fr)_130px] lg:gap-4">
          <div className="col-span-2 min-w-0 lg:col-span-1">
            <h3 className="line-clamp-2 break-words font-medium">{i.name || i.sku}</h3>
            <p className="mt-1 break-all text-xs text-muted-foreground">{i.sku} · {i.unit}</p>
          </div>
          <div className="text-xs">{i.start ? <span>С {dayText(i.start)}</span> :
            canEdit ? <Button variant="link" size="sm" className="h-auto p-0" onClick={() => openStock(i.id)}>Ввести остаток</Button> :
              <span className={badge}>Нет остатков</span>}</div>
          <div className="text-right tabular-nums">{integers.format(i.own)} {i.unit}</div>
          <div className="font-medium tabular-nums lg:text-right">{priceText(i.current?.kopecks)}
            {i.gap && <p className={warning + ' text-xs'}>Нужна цена на {dayText(i.gap)}</p>}
            <p className="text-xs font-normal text-muted-foreground">{i.current ? i.current.estimated ? 'По поступлениям' : 'С ' + dayText(i.current.day) : 'Нет цены'}</p>
          </div>
          {canEdit && <Button size="sm" variant="outline" onClick={() => setTarget({ item: i })}>{i.gap ? 'Указать цену' : 'Изменить цену'}</Button>}
        </article>
      ))}
      {!count && <div className="space-y-2 p-8 text-center text-sm text-muted-foreground">
        <p>{!data.links.length && ozon ? 'Привяжите карточки Ozon к товарам склада.' :
          ozon && !search && filter === 'missing' && data.summary && data.summary.products > 0
            ? data.summary.missing ? 'Есть SKU без карточки склада. Проверьте сопоставление.' :
              'Для всех загруженных SKU есть расчёт себестоимости.'
            : 'Нет товаров по выбранным условиям.'}</p>
        {(search || filter !== 'all') && <Button variant="outline" size="sm" onClick={() => {
          setSearch(''); setFilter('all'); setLimit(50);
        }}>Сбросить фильтры</Button>}
      </div>}
      {count > limit && <div className="p-3 text-center"><Button variant="outline" onClick={() => setLimit(limit + 50)}>Показать ещё · осталось {count - limit}</Button></div>}
    </div>
    {canEdit && <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" onClick={() => setTool('import')}>Товары из Ozon</Button>
      <Button variant="outline" size="sm" onClick={() => { setMatchQuery(''); setTool('matching'); }}><Link2 />Сопоставление</Button>
      <Button variant="outline" size="sm" onClick={() => setTool('source')}>Цены для юнит-экономики</Button>
    </div>}
    {duplicate && <PrimaryOfferDialog target={duplicate} data={data} close={() => setDuplicate(null)} saved={save} />}
    {target && <CostDialog data={data} target={target} onSave={save} onClose={() => setTarget(null)} addItem={(done) => setAdd({ done })} />}
    {tool === 'prices' && <PriceListDialog data={data} items={priority} onSave={save} onClose={() => setTool(null)} />}
    {tool === 'matching' && <MatchingDialog open initialSearch={matchQuery} onDone={save} onClose={() => setTool(null)} />}
    {tool === 'import' && <OzonImportDialog open onDone={save} onClose={() => setTool(null)} />}
    {tool === 'source' && <CostSourceDialog open onDone={() => save('Источник себестоимости обновлён.')} onClose={() => setTool(null)} />}
    {add && <CreateStockItemDialog close={() => setAdd(null)} done={(i) => { add.done(i); setAdd(null); emitStockChanged(); }} />}
  </section>;
}
