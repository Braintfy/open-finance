// PURPOSE: Search, compare and resolve WB requirements per offer, category or explicit selection.
'use client';

import { useMemo, useState } from 'react';
import {
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  FileText,
  FolderTree,
  Search,
  Send,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { articleKey, duplicateKeys, plural } from '@/lib/product-transfer/compare';
import type { CatalogItem, Draft, JournalRow, Preview } from '@/lib/product-transfer/model';
import { ProductEditor, Source, type Directory, type Loader } from './editor';
import { review, type ReviewRow, type Filter } from './review';
import { AssignSubject, ApplyTemplate } from './templates';
import { CatalogRow } from './catalog-row';
import { Modal, Notice, Select } from './ui';

const filters: { key: Filter; label: string }[] = [
  { key: 'all', label: 'Все активные' },
  { key: 'missing', label: 'Дозаполнить' },
  { key: 'ready', label: 'Готовы' },
  { key: 'exists', label: 'Совпадения' },
  { key: 'archive', label: 'Архив' },
];
const perPage = 25;

export function CatalogList({
  items,
  draft,
  update,
  preview,
  infos,
  load,
  journal,
  disabled,
  canPublish,
  start,
  create,
}: {
  items: CatalogItem[];
  draft: Draft;
  update: (value: Draft) => boolean;
  preview: Preview | null;
  infos: Directory;
  load: Loader;
  journal: JournalRow[];
  disabled: boolean;
  canPublish: boolean;
  start: (rows: ReviewRow[]) => void;
  create: (subject?: number, after?: () => void) => void;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [category, setCategory] = useState('');
  const [page, setPage] = useState(0);
  const [selection, setSelection] = useState(new Set<string>());
  const [dialog, setDialog] = useState<'subject' | 'category' | 'apply' | null>(null);
  const [opened, setOpened] = useState<ReviewRow>();
  const { rows, categories } = useMemo(
    () => review(items, draft, preview, infos, journal),
    [items, draft, preview, infos, journal],
  );
  const needle = articleKey(search);
  const visible = rows.filter(
    (r) =>
      (!category || r.item.product.categoryKey === category) &&
      (!needle || r.search.includes(needle)),
  );
  const archive = visible.filter((r) => r.item.product.archived);
  const active = visible.filter((r) => !r.item.product.archived);
  const groups = {
    all: active,
    archive,
    exists: active.filter((r) => r.blocked),
    ready: active.filter((r) => r.canCreate && !r.duplicate),
    missing: active.filter((r) => !r.blocked && (!r.canCreate || r.duplicate)),
  };
  const shown = groups[filter];
  const pages = Math.ceil(shown.length / perPage);
  const index = Math.min(page, Math.max(0, pages - 1));
  const selectable = shown.filter((r) => !r.blocked);
  const allSelected =
    !!selectable.length && selectable.every((r) => selection.has(r.item.product.id));
  const selected = rows.filter((r) => !r.blocked && selection.has(r.item.product.id));
  const ready = selected.filter((r) => r.canCreate);
  const readyInView = selectable.filter((r) => r.canCreate && !r.duplicate);
  const duplicates = duplicateKeys(
    ready.map((r) => ({ id: r.item.product.id, vendor: r.vendor, codes: r.codes })),
  );
  const invalid = selected.length - ready.length;
  const assign =
    dialog === 'category'
      ? rows.filter((r) => !r.blocked && r.item.product.categoryKey === category)
      : selected;
  const oneCategory =
    assign.length &&
    assign.every((r) => r.item.product.categoryKey === assign[0].item.product.categoryKey);
  const common = selected[0]?.edit.subjectId;
  const problem = duplicates.size
    ? 'Повторы артикулов или баркодов · ' + duplicates.size
    : invalid
      ? 'Осталось заполнить · ' + invalid
      : !preview || preview.readOnly
        ? 'Для отправки нужен доступ на запись'
        : selected.length > preview.quota
          ? 'Свободных карточек WB · ' + preview.quota
          : '';
  const options = [...categories]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
  function toggle(targets: ReviewRow[], checked: boolean) {
    const next = new Set(selection);
    for (const r of targets) {
      if (checked) next.add(r.item.product.id);
      else next.delete(r.item.product.id);
    }
    setSelection(next);
  }
  function commit(value: Draft) {
    if (update(value)) setDialog(null);
  }
  return (
    <>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-[2_1_230px]">
            <Search
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              aria-label="Поиск товаров"
              className="ot-input w-full pl-9"
              type="search"
              placeholder="Артикул, название, SKU или баркод"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(0);
              }}
            />
          </div>
          <div className="min-w-0 flex-[1_1_180px]">
            <Select
              label="Категория Ozon"
              value={category}
              options={options}
              placeholder="Все категории Ozon"
              onChange={(key) => {
                setCategory(key);
                setPage(0);
              }}
            />
          </div>
          {preview && category && (
            <Button
              size="sm"
              variant="outline"
              disabled={
                disabled || !rows.some((r) => !r.blocked && r.item.product.categoryKey === category)
              }
              onClick={() => setDialog('category')}
            >
              <FolderTree />
              Предмет для категории
            </Button>
          )}
        </div>
        <div className="ot-filters" aria-label="Состояние товаров">
          {filters
            .filter(({ key }) => preview || key === 'all' || key === 'archive')
            .map(({ key, label }) => (
              <button
                key={key}
                aria-pressed={key === filter}
                onClick={() => {
                  setFilter(key);
                  setPage(0);
                }}
              >
                {label} · {groups[key].length}
              </button>
            ))}
        </div>
      </div>
      {preview && !!selectable.length && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              className="ot-tick"
              type="checkbox"
              checked={allSelected}
              disabled={disabled}
              onChange={() => toggle(selectable, !allSelected)}
            />
            Все по фильтру · {selectable.length}
          </label>
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled || !readyInView.length}
            onClick={() => setSelection(new Set(readyInView.map((r) => r.item.product.id)))}
          >
            <CheckCheck />
            Выбрать готовые · {readyInView.length}
          </Button>
        </div>
      )}
      <section className="ot-panel ot-list" aria-label="Сравнение товаров">
        <div className="ot-row ot-list-head">
          <span />
          <span>Товары Ozon</span>
          <span className="ot-direction" />
          <span>Карточки Wildberries</span>
          <span className="ot-status">Результат</span>
          <span />
        </div>
        {shown.slice(index * perPage, (index + 1) * perPage).map((r) => (
          <CatalogRow
            key={r.item.product.id}
            row={r}
            ready={!!preview}
            disabled={disabled}
            selected={!r.blocked && selection.has(r.item.product.id)}
            toggle={() => toggle([r], !selection.has(r.item.product.id))}
            open={() => setOpened(r)}
          />
        ))}
        {!shown.length && (
          <div className="px-4 py-12 text-center text-sm text-muted-foreground">
            По этому фильтру товаров нет.
          </div>
        )}
        {pages > 1 && (
          <div className="flex items-center justify-between gap-1 border-t p-3 text-xs">
            <span>
              Страница {index + 1} из {pages}
            </span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                aria-label="Предыдущая страница"
                disabled={!index}
                onClick={() => setPage(index - 1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                size="sm"
                variant="outline"
                aria-label="Следующая страница"
                disabled={index + 1 >= pages}
                onClick={() => setPage(index + 1)}
              >
                <ChevronRight />
              </Button>
            </div>
          </div>
        )}
      </section>
      {preview && !!selected.length && (
        <div className="ot-bar ot-panel">
          <div className="mr-auto text-xs">
            <button
              onClick={() => setSelection(new Set())}
              disabled={disabled}
              className="flex items-center gap-1.5 font-medium"
              aria-label="Снять выделение"
            >
              <X size={14} />
              Выбрано · {plural(selected.length)}
            </button>
            {problem && <p className="mt-0.5 text-[var(--ot-warn)]">{problem}</p>}
            {selected.some((r) => r.item.product.archived) && (
              <p className="text-[var(--ot-warn)]">Включён архив Ozon</p>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => setDialog('subject')}
          >
            <FolderTree />
            Предмет WB
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => setDialog('apply')}
          >
            <FileText />
            Шаблон
          </Button>
          <Button
            className="ot-go"
            size="sm"
            disabled={disabled || !!problem || !canPublish}
            onClick={() => start(selected)}
          >
            <Send />
            Экспорт в WB
          </Button>
        </div>
      )}
      {preview && (dialog === 'category' || dialog === 'subject') && !!assign.length && (
        <AssignSubject
          items={assign.map((r) => r.item)}
          category={dialog === 'category' ? category : undefined}
          subjects={preview.subjects}
          hint={oneCategory ? assign[0].hint : undefined}
          draft={draft}
          load={load}
          commit={commit}
          close={() => setDialog(null)}
        />
      )}
      {preview && dialog === 'apply' && (
        <ApplyTemplate
          items={selected.map((r) => r.item)}
          subjects={preview.subjects}
          infos={infos}
          today={preview.today}
          draft={draft}
          close={() => setDialog(null)}
          commit={commit}
          create={() => {
            setDialog(null);
            create(selected.every((r) => r.edit.subjectId === common) ? common : undefined, () =>
              setDialog('apply'),
            );
          }}
        />
      )}
      {opened &&
        (preview && (!opened.blocked || opened.correction) ? (
          <ProductEditor
            item={opened.item}
            initial={opened.edit}
            subjects={preview.subjects}
            info={opened.info}
            hint={opened.hint}
            load={load}
            today={preview.today}
            close={() => setOpened(undefined)}
            save={(edit) => {
              if (!update({ ...draft, edits: { ...draft.edits, [opened.item.product.id]: edit } }))
                return;
              setOpened(undefined);
            }}
          />
        ) : (
          <Modal
            title={opened.item.product.offerId || 'Данные Ozon'}
            description={
              opened.blocked
                ? 'Повторная отправка отключена.'
                : 'После сверки здесь появятся редактируемые поля WB.'
            }
            close={() => setOpened(undefined)}
          >
            <div className="space-y-3">
              {opened.match && (
                <Notice>
                  Найдено совпадение по артикулу или баркоду · WB № {opened.match.nmId} ·{' '}
                  {opened.match.vendorCode}
                  {opened.match.trash ? ' · В корзине' : ''}. Существующая карточка не изменится.
                </Notice>
              )}
              {opened.locked && (
                <Notice>{opened.locked.receipt.message} Откройте журнал переноса.</Notice>
              )}
              <Source item={opened.item} unmapped={[]} />
            </div>
          </Modal>
        ))}
    </>
  );
}
