// PURPOSE: Save Ozon versions first, then prepare files for other platforms or a separate website ZIP.
'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  Boxes,
  Check,
  FileArchive,
  FileText,
  Images,
  Layers3,
  LoaderCircle,
  MessageSquareText,
  ShieldCheck,
  Store,
  Video,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { storeLabel, type TransferAccount } from '@/lib/product-transfer/model';
import { maxCsvBytes, maxCsvFiles, type ExportOptions } from '@/lib/ozon-export/types';
import { ExportHistory } from './export-history';
import { CardHistory } from './card-history';
import { useVersions } from './use-card-history';
import { scopeLabel, sizeLabel } from './format';
import { useExports } from './use-exports';
import '../product-transfer/transfer.css';
import './export.css';

type Scope = ExportOptions['scope'];
const scopes = [
  ['all', Layers3],
  ['products', Boxes],
  ['reviews', MessageSquareText],
] as const;
const flags = [
  ['photos', Images, 'Фотографии', 'Галереи, обложки и фото из доступных отзывов.'],
  ['videos', Video, 'Видео', 'Прямые ссылки Ozon на MP4. Сборка может занять больше времени.'],
  [
    'raw',
    FileText,
    'Исходные данные',
    'Закрытая папка private с исходными записями, в том числе отзывами по отменённым заказам. Не загружайте её на сайт.',
  ],
] as const;

const defaults: ExportOptions = {
  scope: 'all',
  source: 'api',
  photos: true,
  videos: true,
  raw: true,
};

function Guide() {
  return (
    <section className="ot-panel oe-panel oe-guide">
      <h2>Как использовать архив</h2>
      <ol className="ot-text">
        <li>
          Распакуйте ZIP. Откройте <code>site/index.html</code> для просмотра карточек и фотографий.
        </li>
        <li>
          Сверьте пропуски в <code>tables/</code> и <code>manifest.json</code>. В{' '}
          <code>site/index.json</code> перечислены все части выгрузки.
        </li>
        <li>
          Импортируйте JSON и папку <code>site/media/</code> в черновики. Проверьте привязку
          отзывов, права на контент и личные данные перед публикацией.
        </li>
      </ol>
    </section>
  );
}

function Builder({ ozonId }: { ozonId: string }) {
  const state = useExports(ozonId);
  const history = useVersions(ozonId, state.jobs);
  const { pending, running, execute, probe, error } = state;
  const [options, setOptions] = useState(defaults);
  const [files, setFiles] = useState<File[]>([]);
  const [nonce, setNonce] = useState(0);
  const locked = !!running || !!pending;
  const starting = pending === 'start' || pending === 'capture';
  const reviews = options.scope !== 'products';
  const fromCsv = reviews && options.source === 'csv';
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  const badFiles =
    files.length > maxCsvFiles ||
    bytes > maxCsvBytes ||
    files.some((f) => !f.size || !/\.csv$/i.test(f.name));
  const denied = reviews && !fromCsv && probe?.allowed === false;
  const disabled =
    locked ||
    !state.jobs ||
    (fromCsv && (!files.length || badFiles)) ||
    (denied && options.scope === 'reviews');
  function choose(scope: Scope) {
    setOptions({ ...options, scope });
  }
  function start() {
    if (disabled) return;
    void execute(
      { action: 'start', options: { ...options, source: fromCsv ? 'csv' : 'api' } },
      fromCsv ? files : [],
    );
  }
  return (
    <div className="oe-columns">
      <CardHistory {...state} ozonId={ozonId} history={history} />
      {!!state.jobs?.length && (
        <a href="#archives" className="oe-jump">
          <FileArchive size={16} />
          {running ? 'К текущей выгрузке' : 'К моим архивам'} · {state.jobs.length}
        </a>
      )}
      <section className="ot-panel oe-panel oe-options" aria-label="Настройки архива">
        <header className="space-y-1">
          <h2 className="flex items-center gap-2">
            <FileArchive size={18} />
            Отдельный ZIP для сайта
          </h2>
          <p className="oe-small">
            Товары, отзывы и медиа для сайта. Можно дополнить выгрузку отчётами CSV из кабинета
            Ozon.
          </p>
        </header>
        <fieldset disabled={locked}>
          <legend>Что выгрузить</legend>
          <div className="oe-choices">
            {scopes.map(([key, Icon]) => (
              <label key={key}>
                <input
                  type="radio"
                  name="scope"
                  value={key}
                  checked={key === options.scope}
                  onChange={() => choose(key)}
                />
                <Icon size={18} />
                <span>{scopeLabel[key]}</span>
              </label>
            ))}
          </div>
          <p className="ot-text text-muted-foreground">
            {options.scope === 'reviews'
              ? 'Сохраним отзывы и оценки со связью по SKU или артикулу. Карточки в этот архив не войдут.'
              : 'Загрузим все карточки, включая архивные и варианты. Сохраним описания, характеристики, рич-контент, цены и ссылки на медиа.'}
            {options.raw &&
              options.scope !== 'reviews' &&
              ' Остатки по складам, комиссии и реестр документов попадут в закрытую часть архива.'}
          </p>
          <p className="oe-small">
            {options.scope === 'products' && options.raw && options.videos && options.photos
              ? 'Полный ZIP с товарами останется в истории карточек.'
              : 'Этот ZIP доступен в течение суток. Для постоянного хранения карточек нажмите «Импортировать с Ozon» вверху.'}
          </p>
        </fieldset>
        {reviews && (
          <fieldset disabled={locked}>
            <legend>Источник отзывов</legend>
            <div className="oe-source">
              <div className="oe-switch">
                {(['api', 'csv'] as const).map((key) => (
                  <label key={key}>
                    <input
                      type="radio"
                      name="source"
                      value={key}
                      checked={key === options.source}
                      onChange={() => setOptions({ ...options, source: key })}
                    />
                    {key === 'api' ? 'API Ozon' : 'Файлы CSV'}
                  </label>
                ))}
              </div>
              {!fromCsv && (
                <Button variant="outline" onClick={() => void execute({ action: 'probe' })}>
                  {pending === 'probe' ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <ShieldCheck />
                  )}
                  Проверить доступ
                </Button>
              )}
            </div>
            {fromCsv ? (
              <>
                <p className="ot-text text-muted-foreground">
                  В кабинете Ozon выгрузите отзывы по месяцам и выберите отчёты вместе. Фото
                  сохранятся, если в CSV есть прямые ссылки на файлы Ozon.
                </p>
                <label className="oe-file">
                  Отчёты Ozon · до {maxCsvFiles} CSV, всего до {sizeLabel(maxCsvBytes)}
                  <input
                    key={nonce}
                    type="file"
                    multiple
                    accept=".csv,text/csv"
                    aria-label="Отчёты Ozon в CSV"
                    onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
                  />
                </label>
                {files.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="oe-small">
                      Выбрано · {files.length} · {sizeLabel(bytes)}
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setFiles([]);
                        setNonce((n) => n + 1);
                      }}
                    >
                      Снять выбор
                    </Button>
                  </div>
                )}
                {badFiles && (
                  <p role="alert" className="oe-notes" data-tone="error">
                    Проверьте формат, размер и количество CSV. Пустые файлы не принимаются.
                  </p>
                )}
              </>
            ) : (
              <>
                {!probe && (
                  <p className="ot-text text-muted-foreground">
                    Все доступные отзывы и оценки без ограничения по дате. Ozon может потребовать
                    подписку. Если API недоступен, выберите CSV.
                  </p>
                )}
                {probe && (
                  <div className="oe-notes" role="status" data-tone={probe.allowed ? 'ok' : 'warn'}>
                    <p>
                      {probe.allowed && <Check className="mr-1 inline" size={14} />}
                      {probe.message}
                      {probe.count !== null && ' Отзывов по данным Ozon · ' + probe.count + '.'}
                    </p>
                    {!probe.allowed && (
                      <p>Можно выбрать «Файлы CSV» и приложить отчёты из кабинета.</p>
                    )}
                    {denied && options.scope === 'all' && (
                      <p>Если доступ не изменится, в ZIP попадут только товары.</p>
                    )}
                  </div>
                )}
              </>
            )}
          </fieldset>
        )}
        <fieldset disabled={locked}>
          <legend>Что сохранить в ZIP</legend>
          <div className="oe-flags">
            {flags.map(([key, Icon, label, note]) => (
              <label key={key}>
                <Icon size={18} className="mt-0.5 text-muted-foreground" />
                <span>
                  <b>{label}</b>
                  <span className="oe-small">{note}</span>
                </span>
                <input
                  type="checkbox"
                  aria-label={label}
                  checked={options[key]}
                  onChange={(e) => setOptions({ ...options, [key]: e.target.checked })}
                />
              </label>
            ))}
          </div>
          {(!options.photos || !options.videos) && (
            <p className="oe-small">Для отключённых медиа сохраним только разрешённые ссылки.</p>
          )}
        </fieldset>
        {error && (
          <p data-tone="error" className="oe-notes">
            {error}
          </p>
        )}
        <footer>
          <Button className="ot-primary" size="lg" onClick={start} disabled={disabled}>
            {starting || running ? (
              <LoaderCircle className="animate-spin motion-reduce:animate-none" />
            ) : (
              <FileArchive />
            )}
            {running
              ? 'Собираем ZIP'
              : starting
                ? 'Запускаем…'
                : denied && options.scope === 'all'
                  ? 'Собрать ZIP с товарами'
                  : 'Собрать ZIP'}
          </Button>
          <p className="oe-small">
            До 8 ГиБ на ZIP · В «Моих архивах» 24 часа
            <br />
            Выгрузка ничего не публикует.
          </p>
        </footer>
      </section>
      <aside className="oe-aside">
        <ExportHistory {...state} ozonId={ozonId} versions={history.data?.versions} />
        <Guide />
      </aside>
    </div>
  );
}

export function ExportPage({ accounts }: { accounts: TransferAccount[] }) {
  const [selected, select] = useState(accounts.length === 1 ? accounts[0].id : '');
  return (
    <div className="ot-page oe-page">
      <Link className="oe-back" href="/app/marketplaces/transfer">
        <ArrowLeft size={14} />
        Перенос товаров
      </Link>
      <header className="oe-head">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Импорт и экспорт</h1>
          <p className="ot-text mt-1 text-muted-foreground">
            Импортируйте каталог Ozon и подготовьте файл для Wildberries, Яндекс Маркета или сайта.
            Ничего не публикуется.
          </p>
        </div>
        {accounts.length > 0 && (
          <label className="oe-store">
            <Store size={16} />
            <span className="sr-only">Магазин Ozon</span>
            <select
              className="ot-input"
              value={selected}
              onChange={(e) => select(e.target.value)}
              aria-label="Магазин Ozon"
            >
              {accounts.length > 1 && <option value="">Выберите магазин Ozon</option>}
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {storeLabel(a, accounts)}
                </option>
              ))}
            </select>
          </label>
        )}
      </header>
      {selected ? (
        <Builder key={selected} ozonId={selected} />
      ) : (
        <section className="ot-panel oe-panel">
          <h2>{accounts.length ? 'Выберите магазин Ozon' : 'Подключите Ozon'}</h2>
          <p className="ot-text">
            Для импорта и подготовки файлов достаточно магазина Ozon. Подключать другие площадки не
            нужно.
          </p>
          <div>
            <Button asChild className="ot-primary">
              <Link href="/app/settings/integrations">Настроить подключения</Link>
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
