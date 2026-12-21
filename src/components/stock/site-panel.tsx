// PURPOSE: Compare unique Restoremind stock groups to their FBS and own-warehouse references, never summing channels.
'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Layers3,
  Loader2,
  Search,
  Settings2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SITE_FILTERS, type SiteFilter, type SitePage, type SiteRow, type SiteStatus } from '@/lib/store-inventory/contract';
import {
  amount,
  RefreshSite,
  SiteState,
  SiteTimes,
  timestamp,
  useSiteFeed,
  useSiteSearch,
  warningClass,
} from './site-feed';
import { ReviewHint, SiteComparisonDetails, StorefrontReview } from './site-comparison';
import { SiteBinding, TargetSummary } from './site-binding';
import { panelClass } from './warehouse-ui';

const source = { hub: 'План сайта', ozon: 'Ozon', mixed: 'План сайта и Ozon' };
const state = {
  ready: 'Доступность рассчитана',
  unknown: 'Нет данных',
  stale: 'Данные устарели',
  needs_baseline: 'Нет исходного остатка',
};
const settings = '/app/settings/integrations#restoremind';

function Summary({ counts: c, stale }: { counts: SitePage['counts']; stale: boolean }) {
  const metrics = [
    ['Группы с данными', amount(c.ready) + ' из ' + amount(c.pools)],
    ['Товары и варианты', amount(c.variants)],
    ['В резерве, шт.', amount(c.held)],
    ['Ожидают возврата, шт.', amount(c.pendingReturns)],
  ] as const;
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border-t pt-3 md:grid-cols-4">
      {metrics.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd
            className={
              'text-xl font-semibold tabular-nums ' + (stale ? 'text-muted-foreground' : '')
            }
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

type Actions = { canEdit: boolean; openStock: (id: string) => void };
function Breakdown({ row: r, canEdit, openStock }: Actions & { row: SiteRow }) {
  const { linked } = r;
  const missing = linked?.kind === 'item' ? [{ itemId: linked.id, sku: linked.sku }]
    : linked?.parts.filter(part => part.needsOpening) ?? [];
  return (
    <div className="mt-3 grid min-w-0 gap-4 rounded-lg bg-muted/40 p-3 text-xs leading-5 sm:grid-cols-2 lg:grid-cols-3">
      <div className="min-w-0">
        <h4 className="mb-1 font-medium">Данные сайта</h4>
        <p>
          Источник · {source[r.source]}
          {r.siteOnly && ' · Только сайт'}
        </p>
        <p>Группа · {r.poolId}</p>
        {r.warehouseId && <p>Склад · {r.warehouseId}</p>}
        <p>
          {state[r.status]}
          {r.observedAt && ' · ' + timestamp(r.observedAt)}
        </p>
        <div className="mt-2 space-y-0.5 border-t pt-2 tabular-nums">
          <p>В резерве · {amount(r.held)} шт.</p>
          <p className={r.shortfall ? warningClass : undefined}>
            Нехватка · {amount(r.shortfall)} шт.
          </p>
          <p>Ожидают возврата · {amount(r.pendingReturns)} шт.</p>
          {!r.siteOnly && (
            <p className="border-t pt-2">
              {r.directFbs
                ? <>По данным Ozon FBS на {timestamp(r.directFbs.fetchedAt)} доступно {amount(r.directFbs.free)} шт.</>
                : 'В последней синхронизации с Ozon нет однозначного совпадения товара и склада FBS.'}
            </p>
          )}
        </div>
      </div>
      <div className="min-w-0">
        <h4 className="mb-1 font-medium">Товары и варианты · {amount(r.mappings.length)}</h4>
        <ul className="max-h-44 overflow-y-auto">
          {r.mappings.map((m, i) => (
            <li key={i}>
              {m.productId}
              {m.variantId && ' · Вариант ' + m.variantId}
            </li>
          ))}
        </ul>
        {r.shared && (
          <p className="mt-1 text-muted-foreground">Один остаток на все варианты группы.</p>
        )}
      </div>
      <div className="min-w-0">
        <h4 className="mb-1 font-medium">
          {linked ? 'Привязка' : r.suggested ? 'Возможное совпадение' : 'Свой склад'}
        </h4>
        {linked || r.suggested ? (
          <TargetSummary target={(linked ?? r.suggested)!} />
        ) : (
          <p>Товар ещё не выбран.</p>
        )}
        {linked?.own === null && (
          <div className="mt-2 space-y-2">
            <p className={warningClass}>Нужны начальные остатки на своём складе.</p>
            {canEdit && missing.map(part => (
              <Button key={part.itemId} size="sm" variant="outline" className="max-w-full"
                onClick={() => openStock(part.itemId)}>
                <span className="truncate">Ввести остаток · {part.sku}</span>
              </Button>
            ))}
          </div>
        )}
      </div>
      <SiteComparisonDetails row={r} />
      {r.attention.length > 1 && (
        <ul className={'col-span-full list-inside list-disc border-t pt-2 ' + warningClass}>
          {r.attention.slice(1).map((reason, i) => (
            <li key={i}>{reason}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Figures({ row: r, stale }: { row: SiteRow; stale: boolean }) {
  const old = stale || r.status !== 'ready';
  const columns = [
    [old && r.websiteAvailable !== null ? 'Сайт ранее' : 'Сайт', r.websiteAvailable],
    [old && r.ozonAvailable !== null ? 'Ozon ранее' : 'Ozon FBS', r.ozonAvailable],
    ['Свой склад', r.linked?.own ?? null],
  ] as const;
  return (
    <dl className="grid min-w-0 grid-cols-3 gap-x-2 text-left tabular-nums">
      {columns.map(([label, value], i) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd
            className={
              'mt-0.5 text-base font-semibold ' +
              (value == null ? 'text-muted-foreground' : old && i < 2 ? warningClass : '')
            }
          >
            {amount(value)}
            {value === null && <span className="sr-only"> Нет данных</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

type RowProps = Actions & {
  row: SiteRow;
  status: SiteStatus;
  stale: boolean;
  loading: boolean;
  onSaved: (notice: string) => void;
};
function Pool(props: RowProps) {
  const { row: r, status, loading, canEdit, stale, onSaved } = props;
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const reason = r.attention[0] || (r.status === 'ready' ? '' : state[r.status]);
  return (
    <article className="min-w-0 border-t p-3 text-sm [overflow-wrap:anywhere] sm:p-4">
      <div className="grid min-w-0 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(280px,0.95fr)_auto] lg:items-center">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 font-medium">{r.label || r.offerId || r.poolId}</h3>
            {r.shared && (
              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs">
                <Layers3 className="size-3" aria-hidden />
                Общий запас · {amount(r.mappings.length)}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {r.offerId || r.poolId} · {r.siteOnly ? 'Только сайт' : source[r.source]}
          </p>
          <p className="text-xs">
            {r.linked
              ? 'Привязано · ' + r.linked.sku
              : r.hasBinding
                ? 'Привязка требует проверки'
                : r.suggested
                  ? 'Совпадение Ozon FBS · ' + r.suggested.sku
                  : 'Без привязки'}
          </p>
          <ReviewHint row={r} />
          {reason && (
            <p className={'flex items-start gap-1.5 text-xs ' + warningClass}>
              <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
              <span>
                {reason}
                {r.attention.length > 1 && ' · ещё ' + amount(r.attention.length - 1)}
              </span>
            </p>
          )}
        </div>
        <Figures row={r} stale={stale} />
        <div className="flex flex-wrap items-center gap-2 lg:w-[108px] lg:justify-end">
          {canEdit && <SiteBinding row={r} status={status} loading={loading} onSaved={onSaved} />}
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? 'Свернуть' : 'Подробнее'}
            <ChevronDown aria-hidden className={expanded ? 'rotate-180' : ''} />
          </Button>
        </div>
      </div>
      <div id={id} hidden={!expanded}>
        {expanded && <Breakdown {...props} />}
      </div>
    </article>
  );
}

export function SitePanel({ canEdit, openStock, focus }: Actions & { focus?: string | null }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SiteFilter>(
    SITE_FILTERS.find(key => key === focus) ?? 'all',
  );
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState('');
  const q = useSiteSearch(query);
  const params = new URLSearchParams({ view: 'pools', q, filter, page: String(page) });
  const { data, status, stale, error, loading, refresh } = useSiteFeed<SitePage>(params.toString());
  const waiting = loading || q !== query.trim();
  const c = data?.counts;
  const filters: [SiteFilter, string, number][] = c
    ? [
        ['all', 'Все', c.pools],
        ['attention', 'Проверить', c.attention],
        ['shared', 'Общий запас', c.shared],
        ['linked', 'Привязаны', c.linked],
        ['suggested', 'Совпал склад FBS', c.suggested],
        ['unlinked', 'Без привязки', c.pools - c.linked],
      ]
    : [];
  if (c) filters.splice(1, 0, ['unavailable', 'Без данных', c.pools - c.ready]);
  const articleDetail = filter === 'article' || filter === 'same' || filter === 'different' || filter === 'missing';
  if (data?.review) {
    const review = data.review;
    filters.push(
      ['article', 'По артикулу без привязки', review.exactArticle],
      ['conflict', 'Другая карточка', review.conflicts],
      ['packs', 'Фасовка и наборы', review.packs],
      ['site', 'Только сайт', review.siteOnly],
      ['unlisted', 'Нет на витрине', review.unlisted],
      ['opening', 'Нужен начальный остаток', review.missingStart],
    );
  }
  const reset = () => {
    setQuery('');
    setFilter('all');
    setPage(1);
  };
  return (
    <section className="min-w-0 space-y-3" aria-label="Остатки сайтов">
      <div className={panelClass + ' space-y-3 p-4'}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">Restoremind</h2>
            {status && <SiteState status={status} stale={stale} />}
          </div>
          <div className="flex flex-wrap gap-2">
            <RefreshSite refresh={refresh} loading={loading} />
            <Button asChild size="sm" variant="outline">
              <Link href={settings}>
                <Settings2 aria-hidden />
                Настройки
              </Link>
            </Button>
          </div>
        </div>
        {status && <SiteTimes status={status} stale={stale} />}
        {status?.generatedAt && c && <Summary counts={c} stale={stale} />}
        {canEdit && status && data?.review && (
          <StorefrontReview review={data.review} status={status} waiting={waiting}
            onSaved={() => { setNotice('Каталог витрины обновлён. Привязки и остатки не изменялись.'); refresh(); }} />
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
            {error}
          </p>
        )}
        {loading && !status && (
          <p role="status" className="text-sm text-muted-foreground">
            Загружаем остатки сайта…
          </p>
        )}
        {status &&
          !status.generatedAt &&
          !status.enabled &&
          status.configured &&
          canEdit &&
          status.canEdit && (
            <Button asChild size="sm">
              <Link href={settings}>Подключить Restoremind</Link>
            </Button>
          )}
      </div>
      {notice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm"
        >
          {notice}
          <Button size="sm" variant="ghost" onClick={() => setNotice('')}>
            Скрыть
          </Button>
        </div>
      )}
      {data && status?.generatedAt && (
        <div className={panelClass}>
          <div className="space-y-3 p-3 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">Сверка остатков</h2>
              <label className="relative min-w-0 flex-1 basis-60 sm:max-w-xs">
                <Search
                  aria-hidden
                  className="absolute left-2.5 top-2.5 size-4 text-muted-foreground"
                />
                <Input
                  aria-label="Поиск по остаткам сайта"
                  type="search"
                  maxLength={100}
                  placeholder="Товар, артикул или вариант"
                  className="h-9 pl-8"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPage(1);
                  }}
                />
              </label>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              Сайт и Ozon уже учитывают резервы. Свой склад показывает, сколько продаж покрывает
              физический остаток. Значения не складываются. Прочерк означает, что данных нет.
            </p>
            {stale && (
              <p className={warningClass + ' text-xs'}>
                Показаны сохранённые данные. Новые привязки будут доступны после обновления остатков
                сайта.
              </p>
            )}
            <div role="group" aria-label="Фильтр групп остатков" className="flex flex-wrap gap-1">
              {filters.map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={key === filter}
                  className={
                    'rounded-md px-2.5 py-1.5 text-xs font-medium focus-visible:ring-2 focus-visible:ring-ring ' +
                    (key === filter
                      ? 'bg-primary/10 text-primary'
                      : 'text-muted-foreground hover:bg-muted')
                  }
                  onClick={() => {
                    setFilter(key);
                    setPage(1);
                  }}
                >
                  {label} <span className="ml-1 tabular-nums">{amount(count)}</span>
                </button>
              ))}
            </div>
            {articleDetail && data.review?.storefrontAt && (
              <div className="flex flex-wrap items-center gap-2 border-t pt-2 text-xs">
                <span className="text-muted-foreground">Сверка с артикулом витрины</span>
                {([['article', 'Все', data.review.exactArticle], ['same', 'Совпал', data.review.same],
                  ['different', 'Отличается', data.review.different], ['missing', 'Не заполнен', data.review.missing]] as const)
                  .map(([key, label, count]) => (
                    <Button key={key} type="button" size="sm" variant={key === filter ? 'secondary' : 'outline'}
                      aria-pressed={key === filter} onClick={() => { setFilter(key); setPage(1); }}>
                      {label} · {amount(count)}
                    </Button>
                  ))}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/30 px-4 py-2 text-xs">
            <span role="status" className="inline-flex items-center gap-1.5">
              {waiting ? (
                <>
                  <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden />
                  Обновляем…
                </>
              ) : (
                <>
                  Найдено {amount(data.found)}
                  {data.pages > 1 && ' · Страница ' + data.page + ' из ' + data.pages}
                </>
              )}
            </span>
            <div className="flex flex-wrap gap-1">
              {(filter !== 'all' || query) && (
                <Button size="sm" variant="ghost" onClick={reset}>
                  Сбросить
                </Button>
              )}
              {data.pages > 1 && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={waiting || data.page <= 1}
                    onClick={() => setPage(data.page - 1)}
                  >
                    <ChevronLeft aria-hidden />
                    Назад
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={waiting || data.page >= data.pages}
                    onClick={() => setPage(data.page + 1)}
                  >
                    Далее
                    <ChevronRight aria-hidden />
                  </Button>
                </>
              )}
            </div>
          </div>
          {!data.rows.length && !waiting && (
            <p className="p-8 text-center text-sm text-muted-foreground">
              {query || filter !== 'all' ? 'Совпадений нет.' : 'На сайте пока нет групп остатков.'}
            </p>
          )}
          {filter === 'unavailable' && data.found > 0 && <p className="border-t px-4 py-3 text-xs leading-5">
            Если группа получает остатки из Ozon, проверьте артикул и склад FBS в подробностях.
            Отсутствие строки по складу не подтверждает нулевой остаток.
          </p>}
          <div aria-busy={waiting}>
            {data.rows.map((row) => (
              <Pool
                key={status.scope + ':' + row.poolId}
                row={row}
                stale={stale}
                status={status}
                canEdit={canEdit && status.canEdit}
                openStock={openStock}
                loading={waiting}
                onSaved={setNotice}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
