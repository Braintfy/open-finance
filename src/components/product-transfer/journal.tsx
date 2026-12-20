// PURPOSE: Track asynchronous WB requests, confirm media safely and show the observed outcome of inventory changes.
'use client';
import { useState } from 'react';
import { History as Clock, ImagePlus, RefreshCw, Search, Warehouse } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  canConfirmGallery,
  MAX_BATCH,
  type JournalRow,
  type Receipt,
} from '@/lib/product-transfer/model';
import { articleKey, stockBlock } from '@/lib/product-transfer/compare';
import type { History } from './history';
import { Inventory } from './inventory';
import { Cancel, Modal, Notice, Photo, rubles } from './ui';

const labels = {
  submitting: 'Запрос начат',
  submitted: 'Ожидаем WB',
  created: 'Создана',
  unknown: 'Нужна сверка',
  rejected: 'Отклонена',
};
const stockLabels = {
  sending: 'Отправка',
  review: 'Требует сверки',
  failed: 'Отказ WB',
  confirmed: 'Подтверждено',
};
const documentLabels = { pending: 'На проверке', approved: 'Одобрено', rejected: 'Отклонено' };
const time = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  year: 'numeric',
  timeZone: 'Europe/Moscow',
});
function Outcome({ r }: { r: Receipt }) {
  const stock = r.stock;
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={
            'ot-pill ' +
            (r.status === 'created'
              ? 'ot-good'
              : r.status === 'rejected'
                ? 'ot-error'
                : 'ot-warning')
          }
        >
          {labels[r.status]}
        </span>
        {r.nmId && <b>WB № {r.nmId}</b>}
        {r.wbBarcode && <span className="text-xs text-muted-foreground">Баркод {r.wbBarcode}</span>}
      </div>
      <p>{r.message}</p>
      {r.status === 'created' && (
        <div className="text-xs text-muted-foreground">
          Фото · {r.photoCount}
          {r.media !== 'manual' && r.media !== 'review' ? ' из ' + r.photos.length : ''}
          {(r.hasDocuments || r.documentStatus) && (
            <span>
              {' '}
              · Проверка WB · {r.documentStatus ? documentLabels[r.documentStatus] : 'Ждём ответа'}
            </span>
          )}
        </div>
      )}
      {r.status === 'rejected' && (
        <p className="text-xs">
          Исправьте карточку во вкладке «Товары» и подтвердите экспорт заново.
        </p>
      )}
      {stock && (
        <div
          className={
            'space-y-1 rounded-xl p-2 text-xs ' +
            (stock.status === 'confirmed' ? 'ot-good' : 'ot-warning')
          }
        >
          <b>
            {stock.warehouseName} · {stockLabels[stock.status]}
          </b>
          <p>
            Отправлено {stock.amount} шт. · На WB{' '}
            {stock.observed === undefined ? 'нет данных' : stock.observed + ' шт.'}
          </p>
          {stock.reason && <p>{stock.reason}</p>}
        </div>
      )}
    </div>
  );
}

export function Journal({
  history,
  store,
  open,
  close,
  inventory,
  photos,
}: {
  history: History;
  store: string;
  open: (list: JournalRow[], media: boolean) => void;
  close: () => void;
  inventory?: JournalRow[];
  photos?: JournalRow;
}) {
  const { rows, pair, busy, tracking } = history;
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(25);
  const [needsAction, setNeedsAction] = useState(false);
  const display = rows.filter(
    ({ receipt: r }) =>
      (!needsAction || r.stock?.status !== 'confirmed') &&
      articleKey([r.title, r.vendorCode, r.offerId, r.nmId, r.wbBarcode].join(' ')).includes(
        articleKey(search),
      ),
  );
  const eligible = display.filter((row) => !stockBlock(row));
  const chosen = eligible.filter((row) => selected.includes(row.id));
  const checkable = display.slice(0, limit).filter(({ receipt: r }) => r.status !== 'rejected');
  const locked = !!busy || !history.ready;
  const batch = eligible.slice(0, MAX_BATCH);
  const all = !!batch.length && batch.every((row) => selected.includes(row.id));
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Журнал и остатки FBS</h2>
        {pair.ozonId && pair.wbId && (
          <Button
            variant="outline"
            size="sm"
            disabled={!!busy}
            onClick={() => void history.check(checkable)}
          >
            <RefreshCw className={busy ? 'animate-spin' : ''} />
            {busy || 'Обновить статусы'}
          </Button>
        )}
      </div>
      {!!tracking && (
        <Notice tone="good">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              Следим за ответом WB в этой вкладке · {tracking}. Сверка и передача фото могут занять
              до 30 минут.
            </span>
            <button
              className="underline underline-offset-4"
              disabled={!!busy}
              onClick={history.stop}
            >
              Остановить автопроверку
            </button>
          </div>
        </Notice>
      )}
      {!rows.length ? (
        <div className="ot-panel flex flex-col items-center gap-2 px-5 py-12 text-center">
          <Clock className="mb-1 text-muted-foreground" size={26} />
          <h3 className="font-medium">Здесь появятся результаты экспорта</h3>
          <p className="ot-text max-w-lg text-muted-foreground">
            После подтверждения WB можно будет проверить фотографии и отдельно указать остатки на
            складе продавца.
          </p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="relative min-w-0 flex-[1_1_210px]">
              <Search
                size={15}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <input
                type="search"
                aria-label="Поиск по журналу"
                className="ot-input w-full pl-9"
                placeholder="Название, артикул или баркод"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setLimit(25);
                  setSelected([]);
                }}
              />
            </div>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="ot-tick"
                checked={needsAction}
                onChange={(e) => {
                  setNeedsAction(e.target.checked);
                  setLimit(25);
                  setSelected([]);
                }}
              />
              Без подтверждённых остатков
            </label>
          </div>
          <div className="text-xs text-muted-foreground">
            Обновление сверяет показанные карточки. Время указано по Москве. Документы WB может
            проверять до трёх дней.
          </div>
          {!!batch.length && (
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                className="ot-tick"
                disabled={locked}
                checked={all}
                onChange={() => setSelected(all ? [] : batch.map((r) => r.id))}
              />
              Выбрать для остатков · {batch.length}
              {eligible.length > MAX_BATCH ? ' из ' + eligible.length : ''}
            </label>
          )}
          <div className="ot-panel divide-y">
            {display.slice(0, limit).map((row) => {
              const { id, receipt: r } = row;
              const reason = stockBlock(row);
              const canSend =
                r.status === 'created' &&
                ['pending', 'failed'].includes(r.media) &&
                !!r.photos.length;
              return (
                <article key={id} className="ot-text space-y-3 p-4">
                  <div className="flex flex-wrap items-start gap-3">
                    <input
                      type="checkbox"
                      className="ot-tick mt-1"
                      aria-label={'На склад ' + r.vendorCode}
                      disabled={
                        locked || !!reason || (chosen.length >= MAX_BATCH && !selected.includes(id))
                      }
                      checked={!reason && selected.includes(id)}
                      onChange={() =>
                        setSelected(
                          selected.includes(id)
                            ? selected.filter((other) => other !== id)
                            : [...selected, id],
                        )
                      }
                    />
                    <div className="min-w-0 flex-[1_1_200px] space-y-1">
                      <div className="font-semibold">
                        {r.vendorCode} · {rubles(r.price)}
                      </div>
                      <p>{r.title}</p>
                      <span className="block text-xs text-muted-foreground">
                        {time.format(new Date(r.submittedAt))} · Ozon {r.offerId}
                      </span>
                    </div>
                    <div className="min-w-0 flex-[1.5_1_240px]">
                      <Outcome r={r} />
                    </div>
                    <div className="flex min-w-0 flex-[0_1_205px] flex-wrap gap-2">
                      {r.status !== 'rejected' && (
                        <Button
                          disabled={locked}
                          variant="outline"
                          size="sm"
                          onClick={() => void history.check([row])}
                        >
                          Сверить с WB
                        </Button>
                      )}
                      {canSend && (
                        <Button
                          disabled={locked}
                          variant="outline"
                          size="sm"
                          onClick={() => open([row], true)}
                        >
                          <ImagePlus />
                          Передать фото
                        </Button>
                      )}
                      {canConfirmGallery(r) && (
                        <Button
                          disabled={locked}
                          variant="outline"
                          size="sm"
                          onClick={() => open([row], true)}
                        >
                          Проверил галерею
                        </Button>
                      )}
                      {!reason && (
                        <Button
                          disabled={locked}
                          variant="outline"
                          size="sm"
                          onClick={() => open([row], false)}
                        >
                          <Warehouse />
                          Остаток
                        </Button>
                      )}
                      {r.stock && ['sending', 'review'].includes(r.stock.status) && (
                        <Button
                          disabled={locked}
                          size="sm"
                          variant="outline"
                          onClick={() => void history.verify(row)}
                        >
                          Сверить остаток
                        </Button>
                      )}
                      {reason && !r.stock && r.status === 'created' && (
                        <p className="text-xs text-muted-foreground">{reason}</p>
                      )}
                    </div>
                  </div>
                  <details className="ml-7 text-xs text-muted-foreground">
                    <summary>История действий · {r.events.length}</summary>
                    <ol className="mt-2 space-y-1">
                      {r.events.map(({ at, action }, i) => (
                        <li key={i}>
                          {time.format(new Date(at))} · {action}
                        </li>
                      ))}
                    </ol>
                  </details>
                </article>
              );
            })}
            {!display.length && <p className="p-6 text-center text-sm">Нет подходящих записей.</p>}
            {limit < display.length && (
              <div className="p-2 text-center">
                <Button variant="ghost" onClick={() => setLimit(limit + 25)}>
                  Показать ещё · {display.length - limit}
                </Button>
              </div>
            )}
          </div>
          {!!chosen.length && (
            <div className="ot-panel ot-bar">
              <span className="mr-auto text-sm">На склад FBS · {chosen.length}</span>
              <Button size="sm" disabled={locked} variant="ghost" onClick={() => setSelected([])}>
                Снять выделение
              </Button>
              <Button
                size="sm"
                className="ot-primary"
                disabled={locked}
                onClick={() => open(chosen, false)}
              >
                <Warehouse />
                Настроить остатки
              </Button>
            </div>
          )}
        </>
      )}
      {inventory && (
        <Inventory
          rows={inventory}
          pair={pair}
          store={store}
          close={close}
          done={(updated) => {
            close();
            setSelected([]);
            if (updated) history.merge(updated);
            else void history.run('Читаем журнал…', () => history.refresh());
          }}
        />
      )}
      {photos && canConfirmGallery(photos.receipt) && (
        <Modal
          title="Подтвердить галерею WB?"
          description={store + ' · ' + photos.receipt.vendorCode + ' · WB № ' + photos.receipt.nmId}
          close={close}
          footer={
            <>
              <Cancel close={close} />
              <Button
                className="ot-primary"
                onClick={() => {
                  close();
                  void history.gallery(photos);
                }}
              >
                Подтверждаю галерею
              </Button>
            </>
          }
        >
          {photos.receipt.media !== 'review' && (
            <Notice>
              WB показывает только часть фотографий. Можно дождаться остальных или подтвердить
              текущую галерею после проверки в кабинете WB.
            </Notice>
          )}
          <p className="ot-text">
            Откройте карточку в кабинете WB и убедитесь, что фотографии верны. На WB сейчас фото ·{' '}
            {photos.receipt.photoCount}
            {photos.receipt.hasVideo ? ', есть видео' : ''}. После подтверждения сохраним отметку в
            журнале. Галерея останется без изменений.
          </p>
        </Modal>
      )}
      {photos && !canConfirmGallery(photos.receipt) && (
        <Modal
          title="Передать фотографии в WB?"
          description={
            store +
            ' · ' +
            photos.receipt.vendorCode +
            '. Отправим только в пустую галерею WB № ' +
            photos.receipt.nmId +
            '.'
          }
          close={close}
          footer={
            <>
              <Cancel close={close} />
              <Button
                className="ot-primary"
                onClick={() => {
                  close();
                  void history.photos(photos);
                }}
              >
                Передать · {photos.receipt.photos.length}
              </Button>
            </>
          }
        >
          <div className="flex flex-wrap gap-2">
            {photos.receipt.photos.map((url) => (
              <Photo key={url} url={url} />
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
