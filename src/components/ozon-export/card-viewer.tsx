// PURPOSE: Side-by-side private Ozon card previews rendered as text and local media only.
import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ImageOff, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogTitle } from '@/components/ui/dialog';
import type { CardDetail, CardVersion } from '@/lib/ozon-export/history-types';
import { versionTime } from './format';
import { localMedia, useCardHistory } from './use-card-history';

type Side = 'Раньше' | 'Выбранная версия';

export function HistoryError({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
      <span className="text-destructive">{error}</span>
      <Button variant="outline" onClick={retry}>
        Повторить
      </Button>
    </div>
  );
}

function Frame({ src, video, alt }: { src: string; video: boolean; alt: string }) {
  const [unavailable, fail] = useState(false);
  if (unavailable)
    return (
      <span className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
        <ImageOff />
        Файл недоступен
      </span>
    );
  if (video)
    return (
      <video
        src={src}
        controls
        playsInline
        preload="metadata"
        aria-label={alt}
        onError={() => fail(true)}
      />
    );
  return (
    <a
      href={src}
      target="_blank"
      rel="noreferrer"
      aria-label={alt + ' · открыть оригинал в новой вкладке'}
    >
      {/* Same-origin, protected by the user's session. Do not proxy through the Next image cache. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt} decoding="async" onError={() => fail(true)} />
    </a>
  );
}

function Gallery({ card, side }: { card: CardDetail; side: Side }) {
  const [index, setIndex] = useState(0);
  const photos = card.photos.filter(localMedia);
  const files = photos.concat(card.videos.filter(localMedia));
  if (!files.length) return <p className="oe-small">Нет сохранённых фото и видео</p>;
  const video = index >= photos.length;
  const kind = video ? 'Видео' : 'Фото';
  return (
    <div role="group" aria-label={'Галерея · ' + side} className="grid min-w-0 gap-2">
      <div className="oe-frame">
        <Frame key={index} src={files[index]} video={video} alt={kind + ' · ' + card.name} />
      </div>
      <div className="flex items-center justify-center gap-3">
        {files.length > 1 && (
          <Button
            variant="outline"
            size="icon"
            aria-label={'Предыдущий файл · ' + side}
            onClick={() => setIndex((index + files.length - 1) % files.length)}
          >
            <ChevronLeft />
          </Button>
        )}
        <span aria-live="polite" className="oe-small tabular-nums">
          {kind} · {index + 1} из {files.length}
        </span>
        {files.length > 1 && (
          <Button
            variant="outline"
            size="icon"
            aria-label={'Следующий файл · ' + side}
            onClick={() => setIndex((index + 1) % files.length)}
          >
            <ChevronRight />
          </Button>
        )}
      </div>
    </div>
  );
}

function price(value: string, currency: string | null) {
  const amount = /^\d+([,.]\d{1,2})?$/.test(value)
    ? Number(value.replace(',', '.')).toLocaleString('ru-RU')
    : value;
  return [amount, currency === 'RUB' ? '₽' : currency].filter(Boolean).join(' ');
}

function CardPanel({ card, date, side }: { card: CardDetail; date: string; side: Side }) {
  return (
    <section className="oe-side" aria-label={side}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="font-semibold">{side}</h3>
        <time className="oe-small" dateTime={date}>
          {versionTime(date)} МСК
        </time>
      </div>
      <div className="space-y-1">
        <h4 className="text-base font-medium">{card.name || 'Название не указано'}</h4>
        {card.archived && <span className="oe-tag">В архиве Ozon</span>}
        <p className="oe-small">
          Артикул {card.offerId || '—'} · SKU {card.skus.join(', ') || '—'}
        </p>
        {card.price && (
          <p className="font-medium tabular-nums">
            {price(card.price, card.currency)}
            {card.oldPrice && Number(card.oldPrice) > Number(card.price) && (
              <del className="ml-2 font-normal text-muted-foreground">
                {price(card.oldPrice, card.currency)}
              </del>
            )}
          </p>
        )}
      </div>
      <Gallery card={card} side={side} />
      {card.warnings.length > 0 && (
        <details className="oe-card-notes">
          <summary>Замечания · {card.warnings.length}</summary>
          {card.warnings.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </details>
      )}
      <div className="space-y-1">
        <h4 className="font-medium">Описание</h4>
        <p className="whitespace-pre-wrap text-[13px] leading-relaxed">
          {card.description || 'Нет данных'}
        </p>
      </div>
      <details className="oe-attributes">
        <summary>Характеристики · {card.attributes.length}</summary>
        <dl>
          <dt>ID товара</dt>
          <dd>{card.productId}</dd>
          <dt>Штрихкоды</dt>
          <dd>{card.barcodes.join(', ') || '—'}</dd>
          <dt>Категория</dt>
          <dd>{card.categoryPath.join(' → ') || '—'}</dd>
          {card.attributes.map((attribute, i) => (
            <div key={i} className="contents">
              <dt>{attribute.name}</dt>
              <dd>{attribute.values.join(', ') || '—'}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}

export function CardViewer({
  ozonId,
  productId,
  version,
  previous,
}: {
  ozonId: string;
  productId: string;
  version: CardVersion;
  previous?: CardVersion;
}) {
  // In a narrow dialog a long earlier description could push the chosen version off screen.
  const [wide, setWide] = useState(false);
  const [earlier, setEarlier] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 768px)');
    const sync = () => setWide(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  const { loading, data, error, retry } = useCardHistory({
    action: 'card',
    ozonId,
    id: version.id,
    productId,
  });
  const both = !!(previous && data?.current && data.previous);
  return (
    <>
      <header className="space-y-1 border-b py-4 pl-4 pr-12">
        <DialogTitle>{previous ? 'Сравнение карточек' : 'Карточка Ozon'}</DialogTitle>
        <DialogDescription>
          {data?.comparisonWarning ?? (data && !data.current
            ? 'В выбранной версии карточки нет. Показана предыдущая.'
            : previous && data && !data.previous
              ? 'Новая карточка. В предыдущей версии её не было.'
              : data?.fields.length
                ? 'Изменения · ' + data.fields.join(', ')
                : 'ID товара · ' + productId)}
        </DialogDescription>
        {!wide && both && (
          <div className="oe-comparison pt-1" role="group" aria-label="Показать версию">
            {['Раньше', 'Выбранная версия'].map((name, i) => (
              <button
                type="button"
                key={name}
                aria-pressed={earlier === (i === 0)}
                onClick={() => {
                  setEarlier(i === 0);
                  body.current?.scrollTo({ top: 0 });
                }}
              >
                {name}
              </button>
            ))}
          </div>
        )}
      </header>
      <div ref={body} className="min-w-0 overflow-y-auto overscroll-contain p-3 sm:p-4">
        {loading && (
          <p role="status" className="flex items-center gap-2 text-sm">
            <LoaderCircle size={16} className="animate-spin" />
            Загружаем карточку…
          </p>
        )}
        {error && <HistoryError error={error} retry={retry} />}
        {data && (
          <div
            className={
              'grid min-w-0 items-start gap-3 ' +
              (wide && both ? 'grid-cols-2' : 'mx-auto max-w-xl')
            }
          >
            {previous && data.previous && (!both || wide || earlier) && (
              <CardPanel
                key="previous"
                side="Раньше"
                date={previous.startedAt}
                card={data.previous}
              />
            )}
            {data.current && (!both || wide || !earlier) && (
              <CardPanel
                key="current"
                side="Выбранная версия"
                date={version.startedAt}
                card={data.current}
              />
            )}
          </div>
        )}
      </div>
    </>
  );
}
