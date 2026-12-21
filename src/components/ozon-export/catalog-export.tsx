// PURPOSE: Export only the chosen saved version. Selection is independent of comparison filters and pagination.
import { Download, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { CardVersion } from '@/lib/ozon-export/history-types';
import {
  maxCards,
  type CatalogFormat,
  type Selection,
  type useCatalogExport,
} from './use-catalog-export';

const formats = {
  wb: {
    name: 'Wildberries · XLSX',
    hint: 'Черновик для WB. Проверьте лист «Товары» и перенесите строки в свежий шаблон нужного предмета.',
  },
  yandex: {
    name: 'Яндекс Маркет · YML',
    hint: 'Каталог без цен и остатков. Проверьте бренд и характеристики, добавьте публичные ссылки на фото. Для загрузки нужна версия не старше 10 дней.',
  },
  xlsx: {
    name: 'Универсальный XLSX',
    hint: 'Таблица для других площадок. В ней есть характеристики, штрихкоды, цены Ozon и пути к фото и видео в ZIP этой версии.',
  },
} satisfies Record<CatalogFormat, { name: string; hint: string }>;

export function CatalogExport({
  version,
  state,
  showCards,
}: {
  version: CardVersion;
  state: ReturnType<typeof useCatalogExport>;
  showCards: () => void;
}) {
  const { format, selection, marked, busy, notice } = state;
  const active = version.products - version.archived;
  const counts = { active, all: version.products, selected: marked.size };
  const count = counts[selection];
  const archived =
    selection === 'selected'
      ? [...marked.values()].filter(Boolean).length
      : selection === 'all'
        ? version.archived
        : 0;
  const reason =
    count > maxCards
      ? 'В один файл помещается до 2 000 карточек. Выберите «Отмеченные» и разбейте каталог на части.'
      : !count
        ? selection === 'selected'
          ? 'Отметьте карточки для экспорта в списке ниже.'
          : 'Активных карточек в этой версии нет. Выберите другой состав или версию.'
        : '';

  return (
    <section className="oe-destination" aria-label="Экспорт из версии">
      <div className="oe-file-options">
        <label>
          <span>Формат файла</span>
          <select
            className="ot-input"
            disabled={busy}
            value={format}
            onChange={(e) => state.changeFormat(e.target.value as CatalogFormat)}
          >
            {Object.entries(formats).map(([key, { name }]) => (
              <option value={key} key={key}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Карточки для экспорта</span>
          <select
            className="ot-input"
            disabled={busy}
            value={selection}
            onChange={(e) => {
              const value = e.target.value as Selection;
              state.choose(value);
              if (value === 'selected') showCards();
            }}
          >
            <option value="active">Все активные · {active}</option>
            <option value="all">Все, включая архив · {version.products}</option>
            <option value="selected">Отмеченные · {marked.size}</option>
          </select>
        </label>
        <Button
          type="button"
          className="ot-primary"
          disabled={busy || !!reason}
          aria-describedby="oe-format-hint oe-scope-hint"
          onClick={() => void state.download()}
        >
          {busy ? (
            <LoaderCircle className="animate-spin motion-reduce:animate-none" />
          ) : (
            <Download />
          )}
          {busy ? 'Формируем файл…' : 'Скачать файл · ' + count}
        </Button>
      </div>
      <p id="oe-format-hint" className="oe-small">
        {formats[format].hint}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p id="oe-scope-hint" className="oe-small" role="status">
          {reason ||
            (selection === 'selected'
              ? 'В файл войдут отмеченные карточки со всех страниц.'
              : 'Поиск и фильтры не влияют на состав файла.')}
          {archived > 0 && <strong className="oe-archived"> Из архива Ozon · {archived}.</strong>}
          {selection !== 'selected' &&
            marked.size > 0 &&
            ' Для выгрузки по отметкам выберите «Отмеченные».'}
        </p>
        {marked.size > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={state.clear} disabled={busy}>
            Снять отметки · {marked.size}
          </Button>
        )}
      </div>
      {notice && (
        <p
          className="oe-notes"
          data-tone={notice.error ? 'error' : 'ok'}
          role={notice.error ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      )}
    </section>
  );
}
