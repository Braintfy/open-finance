// PURPOSE: Show every material choice before creating any WB card, including warnings, price, photos and documents.
'use client';
import { useState } from 'react';
import { Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { plural } from '@/lib/product-transfer/compare';
import { permitName } from '@/lib/product-transfer/documents';
import { outgoingTnved } from '@/lib/product-transfer/fields';
import type { SubjectInfo, TransferSelection } from '@/lib/product-transfer/model';
import { Cancel, Modal, Notice, rubles } from './ui';

export function ConfirmPublish({
  rows,
  warnings,
  subjects,
  infos,
  store,
  busy,
  close,
  send,
}: {
  rows: TransferSelection[];
  warnings: string[][];
  subjects: string[];
  infos?: Readonly<Record<number, SubjectInfo>>;
  store: string;
  busy: string;
  close: () => void;
  send: (codesConfirmed?: true) => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [reviewedCodes, setReviewedCodes] = useState('');
  const codes = rows.map(({ upload }) => {
    const { vendorCode, characteristics, kizMarked, gtin, sizes } = upload.variants[0];
    const tnved = outgoingTnved(infos?.[upload.subjectID], characteristics);
    return { vendorCode, tnved, kizMarked, gtin, barcodes: sizes[0].skus };
  });
  const marked = codes.filter((c) => c.kizMarked).length;
  const missingCode = codes.some((c) => c.kizMarked && !c.tnved.length);
  const review = marked || codes.some((c) => c.gtin) ? JSON.stringify(codes) : '';
  const docs = rows.filter((r) => r.upload.variants[0].documents?.items?.length).length;
  const excluded = rows.filter((r) => r.upload.variants[0].documents?.excludeDocuments);
  const archive = rows.filter((r) => r.product.archived).length;
  const photos = rows.reduce((n, r) => n + r.photos.length, 0);
  return (
    <Modal
      title="Проверка перед экспортом"
      description={
        'Магазин WB «' +
        store +
        '». Будет создано отдельных карточек · ' +
        rows.length +
        '. Остатки остаются без изменений.'
      }
      busy={!!busy}
      close={close}
      footer={
        <>
          <Cancel close={close} disabled={!!busy} />
          <Button
            className="ot-go"
            disabled={!!busy || !confirmed || missingCode || (!!review && reviewedCodes !== review)}
            onClick={() => send(review && reviewedCodes === review ? true : undefined)}
          >
            <Send />
            {busy || 'Создать в WB · ' + rows.length}
          </Button>
        </>
      }
    >
      <div className="ot-text space-y-3">
        <Notice>
          Проверьте цены, предметы и документы. Отправку в реальный кабинет нельзя отменить в Open
          Finance.
          {!!archive && <b className="mt-1 block">Из архива Ozon · {archive}</b>}
        </Notice>
        <p>
          {plural(rows.length)} · Фото {photos} · С документами {docs}
        </p>
        {!!excluded.length && (
          <Notice>
            Вы заявляете WB, что документы не требуются для следующих артикулов ·{' '}
            {excluded.map((r) => r.upload.variants[0].vendorCode).join(', ')}.
          </Notice>
        )}
        <div className="divide-y rounded-xl border">
          {rows.map(({ product: p, upload, photos: links }, i) => {
            const variant = upload.variants[0];
            const size = variant.sizes[0];
            const dims = variant.dimensions;
            const { tnved, kizMarked, gtin, barcodes } = codes[i];
            return (
              <details key={p.id} className="space-y-1.5 break-words p-3">
                <summary>
                  {variant.vendorCode} · {rubles(size.price)} · Фото {links.length}
                  <span className="mt-0.5 block font-normal">{variant.title}</span>
                  <span className="block text-xs font-normal text-muted-foreground">
                    {subjects[i]} · WB № {upload.subjectID}
                  </span>
                  {p.offerId !== variant.vendorCode && (
                    <span className="block text-xs font-normal">Артикул Ozon · {p.offerId}</span>
                  )}
                  <span className="mt-1 block text-xs font-normal">
                    {barcodes?.length ? 'Баркод · ' + barcodes.join(', ') : 'Баркод создаст WB'}
                    {gtin && <b> · Доп. GTIN · {gtin}</b>}
                  </span>
                  {(!!tnved.length || kizMarked !== undefined) && (
                    <span className="block text-xs">
                      {!!tnved.length && 'ТН ВЭД · ' + tnved.join(', ')}
                      {kizMarked !== undefined && (
                        <>
                          {!!tnved.length && ' · '}Маркировка нанесена · {kizMarked ? 'Да' : 'Нет'}
                        </>
                      )}
                    </span>
                  )}
                  {variant.documents?.items?.map((doc, j) => (
                    <span key={j} className="mt-1 block text-xs">
                      {permitName(doc.type)} · {doc.number}
                      {doc.startDate ? ' · с ' + doc.startDate.slice(0, 10) : ''}
                      {doc.endDate
                        ? ' до ' + doc.endDate.slice(0, 10)
                        : doc.isEndless
                          ? ' · бессрочно'
                          : ''}
                    </span>
                  ))}
                  {!!warnings[i].length && (
                    <span className="ot-warning ot-pill mt-1">
                      Проверьте · {warnings[i].length}
                    </span>
                  )}
                </summary>
                <p>
                  Предмет WB № {upload.subjectID} · {variant.brand || 'Без бренда'}
                </p>
                <p>
                  {[dims.length, dims.width, dims.height].join(' × ')} см · {dims.weightBrutto} кг
                </p>
                {warnings[i].map((warning, j) => (
                  <p key={j} className="text-xs text-muted-foreground">
                    {warning}
                  </p>
                ))}
              </details>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          После создания отправим выбранные фотографии, пока открыт журнал. Если прервёте работу,
          продолжить можно из журнала. Уже заполненные галереи пропустим.
        </p>
        {missingCode ? (
          <Notice tone="error">
            Не удалось проверить ТН ВЭД маркированного товара. Обновите предпросмотр.
          </Notice>
        ) : review ? (
          <label className="flex cursor-pointer items-start gap-2 font-medium">
            <input
              className="ot-tick mt-0.5"
              type="checkbox"
              checked={reviewedCodes === review}
              disabled={!!busy}
              onChange={(e) => setReviewedCodes(e.target.checked ? review : '')}
            />
            <span>
              Сверил артикулы, коды ТН ВЭД, баркоды и GTIN товаров.
              {!!marked &&
                ' Подтверждаю нанесение маркировки на отмеченные товары · ' + marked + '.'}
            </span>
          </label>
        ) : null}
        <label className="flex cursor-pointer items-start gap-2 font-medium">
          <input
            className="ot-tick mt-0.5"
            type="checkbox"
            checked={confirmed}
            disabled={!!busy}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          Проверил данные, цены и применимость документов. Подтверждаю создание карточек и передачу
          фото в «{store}».
        </label>
      </div>
    </Modal>
  );
}
