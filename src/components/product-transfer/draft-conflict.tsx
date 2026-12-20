// PURPOSE: Explain draft size limits and require an explicit decision before losing concurrent edits.
'use client';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { DraftConflictInfo } from '@/lib/product-transfer/draft';
import type { useDraft } from './data';
import { Modal, Notice } from './ui';

type Editor = ReturnType<typeof useDraft>;

function ResolveDraft({ draft, conflict }: { draft: Editor; conflict: DraftConflictInfo }) {
  const [open, setOpen] = useState(true);
  const [choice, setChoice] = useState<'server' | 'local'>();
  const [confirmed, setConfirmed] = useState(false);
  const { reason, overlaps } = conflict;
  const busy = draft.state === 'saving';
  function close() {
    setOpen(false);
    setChoice(undefined);
    setConfirmed(false);
  }
  if (!open)
    return (
      <Notice>
        В другой вкладке изменили черновик. Сохранение и экспорт приостановлены.{' '}
        <button className="underline" onClick={() => setOpen(true)}>
          Выбрать версию
        </button>
      </Notice>
    );
  return (
    <Modal
      title="Версии черновика отличаются"
      description="Черновик изменился в другой вкладке. Ваши правки остаются здесь, пока вы не выберете версию. Товары на WB не изменятся."
      close={close}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={close}>
            Решить позже
          </Button>
          <Button
            className="ot-primary"
            disabled={!choice || !confirmed || busy}
            onClick={() => choice && void draft.resolve(choice)}
          >
            {busy
              ? 'Загружаем…'
              : !choice
                ? 'Продолжить'
                : choice === 'server'
                  ? 'Загрузить с сервера'
                  : 'Сохранить мои правки'}
          </Button>
        </>
      }
    >
      <div className="ot-text space-y-4">
        {reason && <Notice>{reason}</Notice>}
        {!!overlaps.length && (
          <div>
            <p className="font-medium">Одновременно изменены · {overlaps.length}</p>
            <ul className="ml-4 mt-1 max-h-32 list-disc overflow-y-auto break-words text-xs">
              {overlaps.slice(0, 20).map((name, i) => (
                <li key={i}>{name}</li>
              ))}
            </ul>
            {overlaps.length > 20 && <p>Показаны первые 20 записей.</p>}
          </div>
        )}
        <fieldset className="space-y-2">
          <legend className="mb-1 font-medium">Как продолжить</legend>
          {(['local', 'server'] as const).map((v) => (
            <label key={v} className="flex cursor-pointer items-start gap-2 rounded-xl border p-3">
              <input
                type="radio"
                name="draft-version"
                className="mt-1"
                disabled={busy}
                checked={choice === v}
                onChange={() => {
                  setChoice(v);
                  setConfirmed(false);
                }}
              />
              <span>
                <b>{v === 'local' ? 'Мои правки' : 'Последняя версия с сервера'}</b>
                <span className="mt-1 block text-xs text-muted-foreground">
                  {v === 'server'
                    ? 'Загрузим весь черновик с сервера. Несохранённые правки в этой вкладке пропадут.'
                    : reason
                      ? 'Заменим черновик на сервере целиком. Изменения из другой вкладки пропадут.'
                      : 'В спорных записях оставим вашу версию целиком. Остальные правки с сервера сохранятся.'}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        {choice && (
          <label className="flex cursor-pointer items-center gap-2 font-medium">
            <input
              type="checkbox"
              className="ot-tick"
              checked={confirmed}
              disabled={busy}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            {choice === 'server'
              ? 'Отказываюсь от несохранённых правок в этой вкладке'
              : reason
                ? 'Подтверждаю замену всего черновика на сервере'
                : 'Подтверждаю замену спорных записей на сервере'}
          </label>
        )}
        {draft.resolutionError && <Notice tone="error">{draft.resolutionError}</Notice>}
      </div>
    </Modal>
  );
}

export function DraftConflict({ draft }: { draft: Editor }) {
  if (draft.limitError)
    return (
      <Modal
        title="Изменения не применены"
        description="Состав черновика остался прежним."
        close={draft.dismissLimit}
        footer={
          <Button className="ot-primary" onClick={draft.dismissLimit}>
            Понятно
          </Button>
        }
      >
        <p className="ot-text">{draft.limitError}</p>
      </Modal>
    );
  if (draft.conflict)
    return (
      <ResolveDraft key={draft.conflict.server.revision} draft={draft} conflict={draft.conflict} />
    );
  if (draft.merged)
    return (
      <Notice onClose={draft.dismissMerge}>
        Независимые правки из двух вкладок объединены. Проверьте черновик перед экспортом.
      </Notice>
    );
  return null;
}
