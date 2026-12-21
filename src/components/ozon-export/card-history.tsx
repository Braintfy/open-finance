// PURPOSE: Browse permanent Ozon product versions independently of expiring review and custom ZIPs.
import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  History,
  LoaderCircle,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import type { CardVersion, VersionFilter, VersionRow } from '@/lib/ozon-export/history-types';
import { CardViewer, HistoryError } from './card-viewer';
import { sizeLabel, versionTime } from './format';
import {
  cardOptions,
  downloadUrl,
  isCapture,
  useCardHistory,
  type useVersions,
} from './use-card-history';
import type { useExports } from './use-exports';

const filters: [VersionFilter, string][] = [
  ['all', 'Все'],
  ['changed', 'Изменены'],
  ['added', 'Новые'],
  ['removed', 'Нет в версии'],
  ['unchanged', 'Без изменений'],
];
const changes = {
  added: ['Новая', 'ok'],
  changed: ['Изменена', 'active'],
  removed: ['Нет в версии', 'warn'],
  unchanged: ['Без изменений', 'muted'],
  initial: ['', 'muted'],
};

function OpenCard({
  row,
  ozonId,
  version,
  previous,
}: {
  row: VersionRow;
  ozonId: string;
  version: CardVersion;
  previous?: CardVersion;
}) {
  const [status, tone] = changes[row.change];
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          className="oe-card-row"
          aria-label={'Открыть карточку ' + (row.offerId || row.productId)}
        >
          <span className="grid min-w-0 gap-1">
            <span className="line-clamp-2 text-sm font-medium">{row.name || 'Нет названия'}</span>
            <span className="oe-small">
              Артикул {row.offerId || '—'} · SKU {row.skus.join(', ') || '—'}
              {row.archived && ' · В архиве Ozon'}
            </span>
          </span>
          <span className="oe-change">
            {status && (
              <span className="oe-tag" data-tone={tone}>
                {status}
              </span>
            )}
            <span className="oe-small">
              {row.fields.length
                ? row.fields.join(' · ')
                : 'Фото ' + row.photoCount + ' · Видео ' + row.videoCount}
            </span>
          </span>
          <ChevronRight aria-hidden size={18} className="text-muted-foreground" />
        </button>
      </DialogTrigger>
      {/* Fetch the selected card only when Radix actually mounts the dialog. */}
      <DialogContent className="ot-modal oe-viewer max-w-5xl gap-0 p-0">
        <CardViewer
          ozonId={ozonId}
          productId={row.productId}
          version={version}
          previous={previous}
        />
      </DialogContent>
    </Dialog>
  );
}

type Query = { q: string; page: number; filter: VersionFilter };
const initial: Query = { q: '', page: 1, filter: 'all' };

function VersionRows({
  ozonId,
  version,
  versions,
  expanded,
  toggle,
}: {
  ozonId: string;
  version: CardVersion;
  versions: CardVersion[];
  expanded: boolean;
  toggle: (on: boolean) => void;
}) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState(initial);
  const term = search.trim();
  useEffect(() => {
    if (term === query.q) return;
    const timer = setTimeout(() => setQuery((old) => ({ ...old, q: term, page: 1 })), 300);
    return () => clearTimeout(timer);
  }, [term, query.q]);

  const { loading, data, error, retry } = useCardHistory({
    ozonId,
    action: 'cards',
    id: version.id,
    ...query,
  });
  const busy = loading || term !== query.q;
  const previous = data
    ? versions.find((v) => v.id === data.previousId)
    : versions[versions.indexOf(version) + 1];

  return (
    <div className="grid min-w-0 gap-3 border-t pt-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          variant="outline"
          aria-expanded={expanded}
          aria-controls="oe-list"
          onClick={() => {
            if (expanded) {
              setSearch('');
              setQuery(initial);
            }
            toggle(!expanded);
          }}
        >
          {expanded ? <ChevronUp /> : <ChevronDown />}
          {expanded ? 'Свернуть карточки' : 'Посмотреть карточки'}
        </Button>
        {previous && (
          <span className="oe-small">
            Сравнение с версией от {versionTime(previous.startedAt)} МСК
          </span>
        )}
      </div>
      {(expanded || previous) && (
        <div className="flex flex-wrap items-center gap-2">
          {expanded && (
            <input
              type="search"
              className="ot-input w-full sm:max-w-64"
              placeholder="Артикул, SKU или название"
              aria-label="Поиск по карточкам Ozon"
              autoComplete="off"
              maxLength={120}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          )}
          {previous && (
            <div className="oe-comparison" role="group" aria-label="Изменения карточек">
              {filters.map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={expanded && query.filter === id}
                  onClick={() => {
                    toggle(true);
                    setQuery({ filter: id, page: 1, q: term });
                  }}
                >
                  {label} <span>{busy ? '…' : (data?.counts[id] ?? '—')}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {data?.comparisonWarning && <p className="oe-small" role="status">{data.comparisonWarning}</p>}
      {error && <HistoryError error={error} retry={retry} />}
      <div id="oe-list" aria-busy={busy} hidden={!expanded}>
        {busy ? (
          <p role="status" className="oe-small">
            Загружаем карточки…
          </p>
        ) : (
          data && (
            <div className="grid min-w-0 gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="oe-small" aria-live="polite">
                  Найдено · {data.found}
                  {data.counts.removed > 0 &&
                    (query.filter === 'all' || query.filter === 'removed') &&
                    '. Карточки с пометкой «Нет в версии» показаны по предыдущей выгрузке.'}
                </span>
                {data.pages > 1 && (
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="icon"
                      aria-label="Предыдущая страница карточек"
                      disabled={data.page <= 1}
                      onClick={() => setQuery({ ...query, page: data.page - 1 })}
                    >
                      <ChevronLeft />
                    </Button>
                    <span className="text-xs tabular-nums">
                      {data.page} из {data.pages}
                    </span>
                    <Button
                      variant="outline"
                      size="icon"
                      aria-label="Следующая страница карточек"
                      disabled={data.page >= data.pages}
                      onClick={() => setQuery({ ...query, page: data.page + 1 })}
                    >
                      <ChevronRight />
                    </Button>
                  </div>
                )}
              </div>
              {data.rows.length ? (
                <div className="oe-card-rows">
                  {data.rows.map((row) => (
                    <OpenCard
                      key={row.productId}
                      row={row}
                      ozonId={ozonId}
                      version={version}
                      previous={previous}
                    />
                  ))}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  Нет подходящих карточек
                  {(term || query.filter !== 'all') && (
                    <Button
                      variant="link"
                      onClick={() => {
                        setSearch('');
                        setQuery(initial);
                      }}
                    >
                      Сбросить фильтры
                    </Button>
                  )}
                </div>
              )}
            </div>
          )
        )}
      </div>
    </div>
  );
}

export function CardHistory({
  ozonId,
  jobs,
  pending,
  running,
  error,
  execute,
  history,
}: ReturnType<typeof useExports> & {
  ozonId: string;
  history: ReturnType<typeof useVersions>;
}) {
  const [selected, select] = useState('');
  const [expanded, toggle] = useState(false);
  const versions = history.data?.versions ?? [];
  const version = versions.find((v) => v.id === selected) ?? versions[0];
  const job = jobs?.find(isCapture);
  const capture = running && isCapture(running);
  const starting = pending === 'start';
  const failed =
    job &&
    job.status !== 'running' &&
    !history.loading &&
    !history.error &&
    !versions.some((v) => v.id === job.id);

  return (
    <section className="ot-panel oe-panel col-span-full" aria-label="История карточек">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="flex items-center gap-2">
            <History size={18} /> История карточек
            {versions.length > 0 && <span className="oe-tag">{versions.length}</span>}
          </h2>
          <p className="oe-small">
            Сохраняем каталог, доступные фото, видео и исходные данные без отзывов. Прошлые версии
            остаются здесь.
          </p>
        </div>
        <Button
          className="ot-primary"
          disabled={!!pending || !!running || !jobs}
          onClick={() => {
            select('');
            void execute({ action: 'start', options: cardOptions });
          }}
        >
          {capture || starting ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
          {capture ? 'Обновляем карточки…' : starting ? 'Запускаем выгрузку…' : 'Обновить карточки'}
        </Button>
      </header>
      {running && (
        <div className="oe-notes" data-tone="active" role="status">
          {capture
            ? 'Получено карточек · ' +
              running.counts.products +
              '. После сборки проверим сохранение версии.'
            : 'Обновление будет доступно после сборки текущего архива.'}{' '}
          <a href="#archives" className="underline">
            К текущей выгрузке
          </a>
        </div>
      )}
      {error && (
        <div className="oe-notes" data-tone="error">
          {error}
        </div>
      )}
      {history.loading && (
        <p className="oe-small" role="status">
          Проверяем сохранённые версии…
        </p>
      )}
      {history.error && <HistoryError error={history.error} retry={history.retry} />}
      {history.data?.warning && (
        <div role="status" className="oe-notes" data-tone="warn">
          {history.data.warning}
        </div>
      )}
      {failed && !running && !starting && (
        <div className="oe-notes" role="status" data-tone="warn">
          {job.status === 'cancelled'
            ? 'Обновление остановлено.'
            : 'Последнее обновление не сохранило версию.'}{' '}
          <a className="underline" href="#archives">
            Подробнее о выгрузке
          </a>
        </div>
      )}
      {version && (
        <>
          <div className="oe-version">
            <label className="grid min-w-0 gap-1">
              <span className="oe-small">Версия каталога · МСК</span>
              <select
                className="ot-input w-full text-ellipsis"
                value={version.id}
                onChange={(event) => {
                  select(event.target.value === versions[0].id ? '' : event.target.value);
                  toggle(true);
                }}
              >
                {versions.map((v, index) => (
                  <option key={v.id} value={v.id}>
                    {index ? '' : 'Последняя · '}
                    {versionTime(v.startedAt)}
                  </option>
                ))}
              </select>
            </label>
            <div className="text-[13px] tabular-nums">
              <b>Карточек {version.products}</b> · В архиве Ozon {version.archived}
              <p className="oe-small">
                Фото {version.photos} · Видео {version.videos}
              </p>
            </div>
            <Button variant="outline" asChild>
              <a href={downloadUrl(ozonId, version.id)} download>
                <Download />
                Скачать ZIP · {sizeLabel(version.bytes)}
              </a>
            </Button>
          </div>
          {version.status === 'partial' && (
            <details key={'notes-' + version.id} className="oe-card-notes">
              <summary>В версии есть замечания</summary>
              <p>
                Карточек с замечаниями · {version.productWarnings}. Недоступных файлов ·{' '}
                {version.failedMedia}.
              </p>
              {version.notes.map((note, i) => (
                <p key={i}>{note}</p>
              ))}
            </details>
          )}
          <VersionRows
            key={version.id}
            version={version}
            versions={versions}
            ozonId={ozonId}
            expanded={expanded}
            toggle={toggle}
          />
        </>
      )}
      {history.data && !version && !running && (
        <p className="oe-small">
          Сохранённых версий пока нет. Нажмите «Обновить карточки», чтобы получить каталог Ozon без
          отзывов.
        </p>
      )}
    </section>
  );
}
