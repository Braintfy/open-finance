// PURPOSE: Show the original item alongside WB's target, duplicate protection and actionable field gaps.
'use client';

import { ArrowRight, ChevronRight, CircleCheck, CircleDashed, TriangleAlert } from 'lucide-react';
import { isSourceImage } from '@/lib/product-transfer/ozon-fields';
import type { ReviewRow } from './review';
import { Photo, rubles } from './ui';

function Result({ row, ready }: { row: ReviewRow; ready: boolean }) {
  if (!ready) return <span className="ot-pill ot-muted">Ждёт сверки</span>;
  if (row.correction) return <span className="ot-pill ot-warning">Исправьте код</span>;
  if (row.match || row.locked)
    return (
      <span className="ot-pill ot-muted">
        {row.match?.trash
          ? 'В корзине WB'
          : row.match || row.locked?.receipt.status === 'created'
            ? 'Уже на WB'
            : 'В журнале'}
      </span>
    );
  if (row.duplicate)
    return (
      <span className="ot-pill ot-warning">
        <TriangleAlert size={13} />
        Проверьте повтор
      </span>
    );
  if (!row.info)
    return (
      <span className="ot-pill ot-warning">
        <CircleDashed size={13} />
        Нужен предмет
      </span>
    );
  if (row.issues)
    return (
      <span className="ot-pill ot-warning">
        <TriangleAlert size={13} />
        Заполнить · {row.issues}
      </span>
    );
  return (
    <span className="ot-pill ot-good">
      <CircleCheck size={13} />
      Готово
    </span>
  );
}

export function CatalogRow({
  row,
  selected,
  ready,
  disabled,
  toggle,
  open,
}: {
  row: ReviewRow;
  selected: boolean;
  ready: boolean;
  disabled: boolean;
  toggle: () => void;
  open: () => void;
}) {
  const {
    item: { product: p },
    edit,
    match,
    locked,
    info,
    hint,
    prior,
  } = row;
  const note = match
    ? 'WB № ' + match.nmId + ' · ' + match.vendorCode
    : locked
      ? locked.receipt.message
      : row.duplicate || row.warning || (row.warnings ? 'Подсказки · ' + row.warnings : '');
  const name = p.offerId || p.sku || p.id;
  return (
    <div className="ot-row" data-selected={selected}>
      <input
        type="checkbox"
        className="ot-tick"
        disabled={disabled || !ready || row.blocked}
        aria-label={'Выбрать ' + name}
        checked={selected}
        onChange={toggle}
      />
      <button
        type="button"
        className="flex min-w-0 items-start gap-3 text-left"
        onClick={open}
        disabled={disabled}
        aria-label={'Открыть ' + name}
      >
        <Photo url={p.photos.find(isSourceImage)} />
        <span className="min-w-0 space-y-1">
          <span className="block text-xs text-muted-foreground">
            {name}
            {p.archived && <span className="ot-pill ot-muted ml-1">Архив</span>}
          </span>
          <span className="line-clamp-2 text-[13px] font-medium leading-snug">
            {p.name || 'Нет названия'}
          </span>
          <span className="block text-xs">
            {p.price === null
              ? 'Без цены'
              : p.currency === 'RUB'
                ? rubles(p.price)
                : p.price + ' ' + p.currency}
            <span className="text-muted-foreground"> · {p.category || 'Без категории'}</span>
          </span>
        </span>
      </button>
      <ArrowRight className="ot-direction text-muted-foreground/60" size={16} />
      <div className="ot-target min-w-0 space-y-1 text-xs text-muted-foreground">
        {!ready ? (
          <span>Запустите предварительную загрузку</span>
        ) : row.blocked ? (
          <>
            <div className="font-medium text-foreground">
              {match?.subjectName || locked?.receipt.vendorCode || 'Совпадение на WB'}
            </div>
            {row.correction ? (
              <button
                type="button"
                disabled={disabled}
                className="underline underline-offset-4"
                onClick={open}
              >
                Исправить артикул или баркод
              </button>
            ) : (
              <p>
                {match ? 'Карточка останется без изменений' : 'Повторная отправка заблокирована'}
              </p>
            )}
          </>
        ) : (
          <>
            <button
              disabled={disabled}
              type="button"
              onClick={open}
              className="text-left text-[13px] font-medium text-foreground hover:underline"
            >
              {info?.subject.name ||
                (hint ? 'Возможно, «' + hint.name + '»' : 'Выбрать предмет WB')}
            </button>
            {info && (
              <div>
                Поля из Ozon · {row.transferred} &nbsp; Фото · {row.photos}
              </div>
            )}
            {row.price !== undefined && (
              <span className="mr-1 inline-block text-foreground">{rubles(row.price)}</span>
            )}
            {edit.templateName && <span className="ot-pill ot-template">{edit.templateName}</span>}
            {prior?.receipt.status === 'rejected' && (
              <p className="text-[var(--ot-error)]">Отказ WB · {prior.receipt.message}</p>
            )}
          </>
        )}
      </div>
      <div className="ot-status space-y-1">
        <Result row={row} ready={ready} />
        {ready && note && (
          <p className="line-clamp-2 text-xs text-muted-foreground" title={note}>
            {note}
          </p>
        )}
      </div>
      <button
        type="button"
        className="ot-next rounded-md p-1 hover:bg-muted"
        disabled={disabled}
        onClick={open}
        aria-label={'Подробнее о ' + name}
      >
        <ChevronRight size={16} />
      </button>
    </div>
  );
}
