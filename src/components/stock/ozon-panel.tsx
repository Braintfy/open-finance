// PURPOSE: Inspect FBS operations, retry local reconciliation, and show the exact stock document behind each posting.
'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleAlert, CloudDownload, FileText, PackageOpen, RefreshCw, Search } from 'lucide-react';
import { OzonSyncDialog } from '@/components/marketplaces/ozon-sync-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { StockDocumentDetails } from './stock-document-details';
import { OzonCaseDetails } from './ozon-case';
import { warehouseCostsHref, warehouseOzonHref } from '@/lib/stock/cost-window';
import { emitStockChanged, useStockChangedListener } from '@/lib/blocks/use-stock-changed';
import type { StockActivity, StockActivityRow, StockReason } from '@/lib/stock/ozon-sync';
import { dayText, fieldClass, panelClass, Reading, useWarehouseData } from './warehouse-ui';
import { stockFetch } from './stock-api';

const reasons: Record<StockReason, string> = {
  'no-link': 'Проверьте привязку SKU к товару',
  'no-opening': 'Ожидает начальных остатков',
  'before-opening': 'Продажа до начала учёта',
  'conflict': 'Расхождение в данных Ozon. Проверьте отправление',
  'locked': 'Дата вне открытого периода',
  'recount': 'На эту дату или позже была инвентаризация. Сверьте фактический остаток',
  'stale-receipt': 'В новой выгрузке нет подтверждения получения. Проверьте возврат в Ozon',
  'shortage': 'Не хватило подтверждённого остатка. Проверьте дату продажи и возвраты',
  'invalid-return': 'Не совпали возвращённые компоненты',
  'no-sale': 'Не найдено подтверждённое списание',
  'no-refund': 'Нет финансового возврата',
  'excess': 'Количество превышает подтверждённый возврат',
  'in-transit': 'Возврат ещё в пути',
  'check-receipt': 'Нужно подтвердить статус возврата',
  'no-receipt': 'Есть возврат денег, нет факта получения',
  'ready': 'Можно провести при сверке',
  'posted': 'Списано со своего склада',
  'returned': 'Принято на свой склад',
  'external': 'Товар на складе Ozon',
  'unavailable': 'Обновите статусы возвратов',
  'inactive': 'Компонент отправлен в архив',
  'missing-source': 'Проведено ранее. Проверьте исходное начисление или возврат',
};
const visual: Record<string, string> = {
  UnverifiedSellerReceipt: 'Статус не подтверждён',
  ReceivedBySeller: 'Получено продавцом', MovingToSeller: 'В пути к продавцу',
  ArrivedAtReturnPlace: 'В пункте выдачи', WaitingShipment: 'Ожидает отправки',
  ReturnedToOzon: 'Поступило на Ozon', Utilized: 'Утилизировано', PotentiallyLost: 'Возможна утеря',
  MoneyReturned: 'Возвращены деньги',
};
type Tab = 'review' | 'automatic' | 'pending' | 'journal';
type Response = { canEdit: boolean; data: StockActivity | null; shops: { id: string; name: string }[] };
const dateTime = new Intl.DateTimeFormat('ru', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
const number = new Intl.NumberFormat('ru');

export function StockOzonPanel({ openStock, shop, cases }: { openStock: () => void; shop: string; cases?: boolean }) {
  const [accountId, setAccountId] = useState(shop);
  const [tab, setTab] = useState<Tab>('review');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState(cases ? 'cases' : 'all');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 360);
    return () => clearTimeout(timer);
  }, [query]);
  const params = new URLSearchParams({ tab, kind, page: String(page), q: search });
  if (accountId) params.set('accountId', accountId);
  const { data: response, error, loading, refresh } = useWarehouseData<Response>('/api/stock/ozon?' + params, true);
  const waiting = loading || search !== query.trim();
  const [activeDoc, setActiveDoc] = useState<StockActivityRow | null>(null);
  const [sync, setSync] = useState(false);
  const [status, setStatus] = useState('');
  const [problem, setProblem] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const busy = useRef(false);
  useStockChangedListener(() => { setStatus(''); setProblem(''); }, 'warehouse-ozon');
  if (!response) return <><Reading error={error} refresh={refresh} />
    {error && accountId && <Link className="text-sm text-primary underline" href={warehouseOzonHref(null)}>Открыть список магазинов</Link>}</>;
  const { data, shops, canEdit } = response;
  if (!data) return <div className={panelClass + ' p-8 text-center text-sm'}>Нет активного магазина Ozon.
    {canEdit && <Link href="/app/settings/integrations" className="ml-2 text-primary underline">Подключить магазин</Link>}</div>;
  const accounts = shops.length > 1;
  const n = data.counters;
  const views = [
    { id: 'review', name: 'На проверку', count: data.reviewCount },
    { id: 'automatic', name: 'Разобрано автоматически', count: data.automaticCount },
    { id: 'pending', name: 'К проведению', count: data.pendingCount },
    { id: 'journal', name: 'Проведено', count: data.documentCount },
  ] as const;
  const rows = data[tab];
  const select = (key: Tab) => { setTab(key); setKind('all'); setQuery(''); setSearch(''); setPage(1); };
  const stats = [
    ['Списано FBS', n.posted, `Из ${number.format(n.fbs)} шт. в начислениях`],
    ['Возвращено на склад', n.returned, 'Получено продавцом'],
    ['Без начала учёта', n.awaiting, 'Ждём ввода остатков'],
    ['Продано FBO', n.fbo, 'Учитывает Ozon'],
  ] as const;
  const reconcile = async () => {
    if (busy.current) return;
    busy.current = true;
    setSubmitting(true); setProblem(''); setStatus('');
    const result = await stockFetch<{ data: StockActivity }>('/api/stock/ozon', {
      method: 'POST', body: JSON.stringify({ accountId: data.accountId }),
    });
    busy.current = false;
    setSubmitting(false);
    if (!result.ok) return setProblem(result.error);
    const { writtenSales, writtenReturns } = result.data.data.counters;
    setStatus(writtenSales || writtenReturns
      ? `Проведено списаний — ${writtenSales}, возвратов — ${writtenReturns}.`
      : 'Сверка завершена. Новых проводок нет.');
    emitStockChanged('warehouse-ozon');
  };
  return <section aria-label="Списания Ozon" className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 space-y-1">
        {accounts ? <select aria-label="Магазин для сверки" className={fieldClass + ' max-w-full'} disabled={submitting || loading}
          value={accountId || data.accountId} onChange={(e) => { setAccountId(e.target.value); setStatus(''); setProblem(''); select('review'); }}>
          {shops.map((s) => <option key={s.id} value={s.id}>{s.name || 'Ozon'}</option>)}
        </select> : <h2 className="break-words font-semibold">{data.shop || 'Ozon'}</h2>}
        <p className="text-xs leading-5 text-muted-foreground">
          {dayText(data.from)} — {dayText(data.through)} · Начисления за {data.coverage.days}/{data.coverage.requested} дн.
          <span className="block">{data.checkedAt ? 'Возвраты проверены ' + dateTime.format(new Date(data.checkedAt)) + ' МСК' : 'Статусы возвратов ещё не загружены'}</span>
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {canEdit && <>
          <Button variant="outline" size="sm" disabled={loading || submitting} onClick={() => setSync(true)}><CloudDownload />Загрузить из Ozon</Button>
          <Button size="sm" disabled={loading || submitting} onClick={reconcile}>
            <RefreshCw className={submitting ? 'animate-spin' : ''} />{submitting ? 'Сверяем…' : 'Повторить сверку'}
          </Button>
        </>}
        {!canEdit && <Button variant="outline" disabled={loading} size="sm" onClick={refresh}><RefreshCw />Обновить</Button>}
      </div>
    </div>
    {(problem || status) && <p role="status" className={'rounded-lg p-3 text-sm ' + (problem ? 'bg-destructive/10 text-destructive' : 'bg-emerald-600/10')}>{problem || status}</p>}
    <dl className={panelClass + ' grid grid-cols-2 lg:grid-cols-4'}>
      {stats.map(([label, value, hint]) => <div key={label} className="min-w-0 border-b border-r p-3 last:border-r-0 lg:border-b-0 sm:p-4">
        <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
        <dd className="my-1 text-2xl font-semibold tracking-tight tabular-nums">{number.format(value)} <span className="text-sm font-normal text-muted-foreground">шт.</span></dd>
        <dd className="text-xs text-muted-foreground">{hint}</dd>
      </div>)}
    </dl>
    <div className="flex flex-wrap items-start gap-2 rounded-lg border border-sky-600/15 bg-sky-500/5 p-3 text-sm leading-5">
      <PackageOpen className="mt-0.5 size-4 shrink-0 text-sky-700 dark:text-sky-300" />
      <div className="min-w-0 flex-1 space-y-1">
        <p>{!data.started ? 'Введите остатки на утро выбранного дня. Дата начала учёта у каждого товара своя.' :
          'До начала учёта продано ' + number.format(n.before) + ' шт. Эти продажи не меняют остатки.'}</p>
        <p className="text-xs text-muted-foreground">
          После загрузки начислений Ozon проводим продажи FBS. Возврат требует исходной продажи, возврата денег и получения продавцом.
          Повторная сверка использует загруженные данные. Остатки в кабинете Ozon не меняются.
        </p>
        {data.historyLimited && <p className={warning}>Автоматическая проверка охватывает последние 400 дней. Более ранние движения проверьте по журналу.</p>}
        {n.invalid > 0 && <p className={warning}>Строк с неоднозначными данными · {n.invalid}. Проверьте начисления.</p>}
        {(!data.receiptsThrough || data.receiptsThrough < data.through) && <p className={warning}>Для автоприхода обновите статусы возвратов через загрузку начислений Ozon.</p>}
      </div>
      {canEdit && n.awaiting > 0 && <Button variant="outline" size="sm" onClick={openStock}>Ввести остатки</Button>}
    </div>
    <div className={panelClass}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
        <div className="flex flex-wrap gap-1">
          {views.map((v) => <button type="button" key={v.id} aria-pressed={v.id === tab} onClick={() => select(v.id)}
            className={'rounded-md px-2.5 py-1.5 text-sm font-medium ' + (tab === v.id ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted')}>
            {v.name} <span className="ml-1 text-xs">{number.format(v.count)}</span>
          </button>)}
        </div>
        <div className="flex min-w-0 flex-wrap gap-2">
          {tab !== 'automatic' && <select className={fieldClass + ' max-w-full'} aria-label="Тип операции" value={kind} onChange={(e) => { setKind(e.target.value); setPage(1); }}>
            <option value="all">Все операции</option><option value="sale">Продажи</option><option value="return">Возвраты</option>
            {tab === 'review' && <option value="cases">Спорные возвраты ({number.format(data.caseCount)})</option>}
          </select>}
          <label className="relative min-w-36 flex-1"><Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
            <Input aria-label="Поиск по операциям" className="min-w-0 pl-8" type="search" placeholder="Отправление или SKU" value={query} maxLength={100} onChange={(e) => { setQuery(e.target.value); setPage(1); }} />
          </label>
        </div>
      </div>
      {(tab === 'automatic' || (tab === 'review' && data.caseCount > 0)) && <p className="border-b bg-muted/30 px-3 py-2 text-xs leading-5 text-muted-foreground">
        <strong className="font-medium text-foreground">{tab === 'automatic'
          ? 'Разобрано без изменения остатков.'
          : 'Спорные возвраты FBS · ' + number.format(data.caseCount) + '.'}</strong>{' '}
        Сверяем количество по отправлению и SKU. У нескольких возвратов одного товара итог общий.
        Ранее выявленные случаи видны до 400 дней.
      </p>}
      {waiting && <p role="status" className="p-3 text-sm text-muted-foreground">Обновляем журнал…</p>}
      {!waiting && data.pages > 1 && <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3 text-sm">
        <span>Найдено {number.format(data.found)} · Страница {data.page} из {data.pages}</span>
        <div className="flex gap-1">
          <Button variant="outline" size="sm" disabled={data.page === 1} onClick={() => setPage(data.page - 1)}>Назад</Button>
          <Button variant="outline" size="sm" disabled={data.page >= data.pages} onClick={() => setPage(data.page + 1)}>Далее</Button>
        </div>
      </div>}
      {!waiting && !rows.length && <div className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
        <CheckCircle2 className="size-4" />{search || kind !== 'all' ? 'Совпадений нет' : tab === 'review' ? 'Сейчас нет вопросов для проверки' : 'Операций пока нет'}
      </div>}
      {!waiting && rows.map((r, index) => <article key={[r.posting, r.sku, r.returnId, index].join(':')}
        className="grid min-w-0 gap-2 border-b p-3 text-sm last:border-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_minmax(0,1.7fr)_auto] lg:items-center lg:gap-4">
        <div className="min-w-0">
          <div className="font-medium">{r.reason === 'no-opening' ? 'Продажи по SKU' : r.kind === 'sale' ? 'Продажа' : 'Возврат'} · {number.format(r.qty)} шт.</div>
          <div className="break-all text-xs text-muted-foreground">{r.reason === 'no-opening' ? 'С ' + dayText(r.day) : dayText(r.day) + ' · ' + r.posting}</div>
        </div>
        <div className="min-w-0"><p className="line-clamp-2 break-words">{r.name || r.offer || 'Карточка Ozon'}</p>
          <p className="break-words text-xs text-muted-foreground">SKU {r.sku}{r.returnId && ' · Возврат ' + r.returnId}</p></div>
        <div className="flex min-w-0 items-start gap-1.5">
          {tab === 'review' && <CircleAlert className={'mt-0.5 size-4 shrink-0 ' + warning} />}
          {tab === 'automatic' && <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-700 dark:text-emerald-300" />}
          <div className="min-w-0 break-words">
            {r.assessment ? <OzonCaseDetails assessment={r.assessment} fallback={reasons[r.reason]} /> : reasons[r.reason]}
            {r.status && (!r.assessment || ['check', 'incomplete'].includes(r.assessment.latest.reason)) &&
              <div className="mt-1 text-xs text-muted-foreground">{r.status.startsWith('Unverified')
                ? 'Статус не подтверждён' : visual[r.status] ?? r.status}</div>}
          </div>
        </div>
        {r.docId ? <Button size="sm" variant="outline" onClick={() => setActiveDoc(r)}><FileText />Документ</Button> :
          <Link className="text-xs font-medium text-primary hover:underline" href={warehouseCostsHref({ accountId: data.accountId }, undefined, r.sku)}>Карточка товара</Link>}
      </article>)}
    </div>
    {activeDoc?.docId && <StockDocumentDetails docId={activeDoc.docId}
      title={(activeDoc.kind === 'sale' ? 'Списание FBS' : 'Возврат FBS') + ' · ' + dayText(activeDoc.day)}
      description={`${activeDoc.posting} · SKU ${activeDoc.sku} · ${activeDoc.qty} шт.`}
      close={() => setActiveDoc(null)} />}
    {sync && <OzonSyncDialog open onOpenChange={setSync} accountId={data.accountId} defaultPreset="auto" onCompleted={() => { window.dispatchEvent(new Event('ozon-sync-completed')); }} />}
  </section>;
}

const warning = 'text-xs text-amber-800 dark:text-amber-300';
