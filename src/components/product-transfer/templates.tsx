// PURPOSE: Named WB templates with optional compatible reuse. Bulk edits preserve manual values and explain exclusions.
'use client';
import { useMemo, useState } from 'react';
import { FilePlus2, FileText, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  MAX_TEMPLATES,
  type CatalogItem,
  type Draft,
  type FieldMap,
  type SubjectInfo,
  type TransferTemplate,
} from '@/lib/product-transfer/model';
import { applyTemplate, editFor, plural, withSubject } from '@/lib/product-transfer/compare';
import type { WbSubject } from '@/lib/product-transfer/wb-client';
import { templatePlan, compatibleSubject } from '@/lib/product-transfer/template-compatibility';
import { FormFields, isCommon, type Directory, type Loader } from './editor';
import { Cancel, Modal, Notice, SubjectSearch } from './ui';
import { errorText } from './data';

export function AssignSubject({
  items,
  category,
  hint,
  subjects,
  draft,
  load,
  commit,
  close,
}: {
  items: CatalogItem[];
  category?: string;
  hint?: WbSubject;
  subjects: WbSubject[];
  draft: Draft;
  load: Loader;
  commit: (value: Draft) => void;
  close: () => void;
}) {
  const [picked, setPicked] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reset = items.filter((item) => {
    const e = editFor(item, draft);
    return (
      e.subjectId &&
      e.subjectId !== picked &&
      (Object.keys(e.manual).length || Object.keys(e.template).length)
    );
  });
  async function assign() {
    setBusy(true);
    setError('');
    try {
      await load(picked);
      const next = { ...draft, edits: { ...draft.edits }, subjects: { ...draft.subjects } };
      if (category) next.subjects[category] = picked;
      for (const item of items) {
        const old = editFor(item, draft);
        if (category && !draft.edits[item.product.id]) continue;
        next.edits[item.product.id] = withSubject(old, picked);
      }
      commit(next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Выбрать предмет WB"
      description={
        category
          ? 'Категория Ozon «' +
            items[0].product.category +
            '». Сохраним соответствие для текущих и будущих товаров этой категории.'
          : 'Только для выбранных товаров. В остальных карточках предмет останется прежним.'
      }
      close={close}
      busy={busy}
      footer={
        <>
          <Cancel close={close} disabled={busy} />
          <Button className="ot-primary" disabled={!picked || busy} onClick={assign}>
            {busy ? 'Получаем требования WB…' : 'Применить · ' + items.length}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <SubjectSearch current={picked} subjects={subjects} onSelect={setPicked} hint={hint} />
        {!!reset.length && !!picked && (
          <Notice>
            У {reset.length} карточек сменится предмет. Снимутся прежние шаблоны и зависящие от
            предмета правки. Основные поля и фото сохранятся.
          </Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </Modal>
  );
}

function fieldCount(t: TransferTemplate) {
  return plural(Object.keys(t.values).length, 'поле', 'поля', 'полей');
}

export function TemplateEditor({
  initial,
  defaultInfo,
  subjects,
  today,
  load,
  close,
  save,
}: {
  initial?: TransferTemplate;
  defaultInfo?: SubjectInfo;
  subjects: WbSubject[];
  today: string;
  load: Loader;
  close: () => void;
  save: (template: TransferTemplate) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [info, setInfo] = useState(defaultInfo);
  const [picked, setPicked] = useState(initial?.subjectId ?? defaultInfo?.subject.id ?? 0);
  const [values, setValues] = useState<FieldMap>(initial?.values ?? {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [replace, setReplace] = useState(initial?.replace ?? false);
  const [view, setView] = useState<'all' | 'docs' | 'attributes' | 'shared'>('all');
  async function select() {
    setBusy(true);
    setError('');
    try {
      setInfo(await load(picked));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const plan = useMemo(() => templatePlan(values, info, today), [info, values, today]);
  const fields = plan.fields.filter((f) => isCommon(f.key));
  const visible = fields.filter(
    (f) =>
      view === 'all' ||
      (view === 'docs' && f.group === 'documents') ||
      (view === 'attributes' && f.group === 'attributes') ||
      (view === 'shared' && f.group !== 'documents' && f.group !== 'attributes'),
  );
  const clean = Object.fromEntries(
    Object.entries(values)
      .filter(([, value]) => value.trim())
      .map(([k, v]) => [k, v.trim()]),
  );
  const stale = Object.keys(clean).filter((k) => !fields.some((f) => f.key === k));
  const invalid = fields.filter(
    (field) =>
      field.issue &&
      (clean[field.key] ||
        (field.key.startsWith('doc') && Object.keys(clean).some((k) => k.startsWith('doc')))),
  );
  const count = Object.keys(clean).length;
  const hasData = !!info && count > 0 && !!name.trim() && !invalid.length && !stale.length;
  function submit() {
    if (!hasData || !info) return;
    save({
      id: initial?.id ?? crypto.randomUUID(),
      name: name.trim(),
      values: clean,
      replace,
      subjectId: info.subject.id,
    });
  }
  return (
    <Modal
      title={initial ? 'Изменить шаблон' : 'Новый шаблон'}
      description="Заполните только общие значения. Артикулы, баркоды, GTIN и подтверждение маркировки задаются для каждого товара отдельно."
      wide={!!info}
      close={close}
      busy={busy}
      footer={
        <>
          {info && (
            <span className="mr-auto text-xs text-muted-foreground">Заполнено полей · {count}</span>
          )}
          <Cancel close={close} disabled={busy} />
          {info ? (
            <Button disabled={!hasData} className="ot-primary" onClick={submit}>
              Сохранить шаблон
            </Button>
          ) : (
            <Button disabled={!picked || busy} className="ot-primary" onClick={select}>
              {busy ? 'Загрузка…' : 'Перейти к полям'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {!info &&
          (!initial ? (
            <SubjectSearch subjects={subjects} current={picked} onSelect={setPicked} />
          ) : (
            <p>{subjects.find((s) => s.id === picked)?.name ?? 'Проверьте наличие предмета WB'}</p>
          ))}
        {error && <Notice tone="error">{error}</Notice>}
        {info && (
          <>
            <div className="ot-pair">
              <label className="block space-y-1">
                <span className="ot-text font-medium">Название шаблона</span>
                <input
                  className="ot-input w-full"
                  placeholder="Например, основная линейка"
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <div className="space-y-1">
                <p className="ot-text font-medium">Предмет WB</p>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span>
                    {info.subject.parent} / <b>{info.subject.name}</b>
                  </span>
                  {!initial && !count && (
                    <Button size="sm" variant="outline" onClick={() => setInfo(undefined)}>
                      Сменить
                    </Button>
                  )}
                </div>
              </div>
            </div>
            <fieldset className="ot-text space-y-1.5 rounded-xl border p-3">
              <legend className="px-1 font-medium">Как заполнять</legend>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="templateMode"
                  checked={!replace}
                  onChange={() => setReplace(false)}
                />
                Только пустые поля
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="templateMode"
                  checked={replace}
                  onChange={() => setReplace(true)}
                />
                Заменять также значения из Ozon
              </label>
              <p className="text-xs text-muted-foreground">
                Ручные правки у товара приоритетнее шаблона. Изменения шаблона не затрагивают уже
                заполненные карточки.
              </p>
            </fieldset>
            {!!stale.length && (
              <Notice>
                Устаревшие поля предмета · {stale.join(', ')}.{' '}
                <button
                  className="underline"
                  onClick={() =>
                    setValues(
                      Object.fromEntries(
                        Object.entries(values).filter(([key]) => !stale.includes(key)),
                      ),
                    )
                  }
                >
                  Убрать из шаблона
                </button>
              </Notice>
            )}
            {!!invalid.length && (
              <Notice>Проверьте поля — {invalid.map((f) => f.label).join(', ')}.</Notice>
            )}
            <div className="ot-filters">
              {(
                [
                  ['all', 'Все поля'],
                  ['docs', 'Документы'],
                  ['attributes', 'Характеристики'],
                  ['shared', 'Основные поля'],
                ] as const
              ).map(([key, label]) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={key === view}
                  onClick={() => setView(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <FormFields fields={visible} manual={values} update={setValues} template />
            {!visible.length && (
              <p className="text-sm text-muted-foreground">
                У этого предмета нет таких общих полей.
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

export function Templates({
  draft,
  infos,
  subjects,
  edit,
  update,
  ready,
}: {
  draft: Draft;
  infos: Directory;
  subjects: WbSubject[];
  edit: (t?: TransferTemplate) => void;
  update: (v: Draft) => void;
  ready: boolean;
}) {
  const [remove, setRemove] = useState<TransferTemplate | null>(null);
  return (
    <section className="ot-panel space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Шаблоны для WB</h2>
          <p className="ot-text text-muted-foreground">
            Выберите строки во вкладке «Товары». Один шаблон можно применить к нескольким предметам
            WB с совместимыми полями.
          </p>
        </div>
        <Button
          className="ot-primary"
          disabled={!ready || draft.templates.length >= MAX_TEMPLATES}
          onClick={() => edit()}
        >
          <Plus />
          Создать шаблон
        </Button>
      </div>
      {!draft.templates.length && (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed p-8 text-center">
          <FilePlus2 className="mb-2 text-muted-foreground" size={28} />
          <h3 className="font-semibold">Повторяющиеся поля можно заполнить один раз</h3>
          <p className="ot-text max-w-md text-muted-foreground">
            {ready
              ? 'Например, сохраните номер декларации, даты, страну производства и габариты упаковки.'
              : 'Выберите магазины и запустите предварительную загрузку, чтобы получить актуальные поля WB.'}
          </p>
        </div>
      )}
      {draft.templates.length >= MAX_TEMPLATES && (
        <Notice>Достигнут лимит в {MAX_TEMPLATES} шаблонов.</Notice>
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {draft.templates.map((t) => (
          <article key={t.id} className="space-y-3 rounded-xl border p-4">
            <FileText size={20} className="text-[var(--ot-template)]" />
            <div>
              <h3 className="font-semibold">{t.name}</h3>
              <p className="ot-text text-muted-foreground">
                {infos[t.subjectId]?.subject.name ??
                  subjects.find((s) => s.id === t.subjectId)?.name ??
                  'Предмет WB № ' + t.subjectId}
              </p>
            </div>
            <p className="text-xs">
              {fieldCount(t)} · {t.replace ? 'С заменой данных Ozon' : 'Только пустые'}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button disabled={!ready} variant="outline" size="sm" onClick={() => edit(t)}>
                <Pencil />
                Изменить
              </Button>
              <Button disabled={!ready} variant="ghost" size="sm" onClick={() => setRemove(t)}>
                <Trash2 />
                Удалить
              </Button>
            </div>
          </article>
        ))}
      </div>
      {remove && (
        <Modal
          title="Удалить шаблон?"
          description="Товары и применённые ранее значения сохранятся."
          close={() => setRemove(null)}
          footer={
            <>
              <Cancel close={() => setRemove(null)} />
              <Button
                variant="destructive"
                onClick={() => {
                  update({
                    ...draft,
                    templates: draft.templates.filter((t) => t.id !== remove.id),
                  });
                  setRemove(null);
                }}
              >
                Удалить шаблон
              </Button>
            </>
          }
        >
          <div className="font-medium">{remove.name}</div>
        </Modal>
      )}
    </section>
  );
}

export function ApplyTemplate({
  items,
  subjects,
  infos,
  today,
  draft,
  commit,
  close,
  create,
}: {
  items: CatalogItem[];
  subjects: WbSubject[];
  infos: Directory;
  today: string;
  draft: Draft;
  commit: (v: Draft) => void;
  close: () => void;
  create: () => void;
}) {
  const [picked, setPicked] = useState('');
  const [reuse, setReuse] = useState(false);
  const template = draft.templates.find((t) => t.id === picked);
  const counts = new Map<number, number>();
  for (const item of items) {
    const id = editFor(item, draft).subjectId;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const base = template ? infos[template.subjectId] : undefined;
  const additional = new Set(
    [...counts.keys()].filter(
      (id) =>
        template &&
        id !== template.subjectId &&
        compatibleSubject(template, base, infos[id], today),
    ),
  );
  const result =
    template && applyTemplate(draft, items, template, reuse ? additional : undefined, infos);
  const fields = template ? templatePlan(template.values, base, today).fields : [];
  return (
    <Modal
      title="Применить шаблон"
      description="По умолчанию заполним выбранные товары того же предмета WB. Предыдущий шаблон будет заменён. Ручные правки сохранятся."
      close={close}
      footer={
        <>
          <Button
            size="sm"
            className="mr-auto"
            variant="ghost"
            disabled={draft.templates.length >= MAX_TEMPLATES}
            onClick={create}
          >
            <Plus />
            Новый шаблон
          </Button>
          <Cancel close={close} />
          <Button
            className="ot-primary"
            disabled={!result?.applied}
            onClick={() => result && commit(result.draft)}
          >
            Применить{result ? ' · ' + result.applied : ''}
          </Button>
        </>
      }
    >
      <div className="space-y-2">
        {!draft.templates.length && (
          <p className="ot-text">Создайте первый шаблон. Выделение товаров сохранится.</p>
        )}
        {draft.templates.map((t) => {
          const count = t.id === picked && result ? result.applied : (counts.get(t.subjectId) ?? 0);
          return (
            <label
              key={t.id}
              className={
                'ot-text flex items-center gap-3 rounded-xl border p-3 ' +
                (counts.size ? 'cursor-pointer' : 'opacity-60')
              }
            >
              <input
                type="radio"
                name="template"
                checked={t.id === picked}
                disabled={!counts.size}
                onChange={() => {
                  setReuse(false);
                  setPicked(t.id);
                }}
              />
              <span className="flex-1">
                <b className="block">{t.name}</b>
                {subjects.find((s) => s.id === t.subjectId)?.name} · {fieldCount(t)} ·{' '}
                {t.replace ? 'С заменой данных Ozon' : 'Только пустые'}
              </span>
              <span>
                {count} из {items.length}
              </span>
            </label>
          );
        })}
        {!counts.size && <Notice>Сначала назначьте товарам предмет WB.</Notice>}
        {template && !!additional.size && (
          <label className="ot-text flex cursor-pointer items-start gap-2 rounded-xl border p-3">
            <input
              type="checkbox"
              className="ot-tick mt-0.5"
              checked={reuse}
              onChange={(e) => setReuse(e.target.checked)}
            />
            <span>
              <b>Применить к другим совместимым предметам</b>
              <span className="my-1 block">
                {[...additional]
                  .map((id) => infos[id].subject.name + ' · ' + counts.get(id))
                  .join(', ')}
              </span>
              <span className="text-xs text-muted-foreground">
                Поля и справочники совместимы. Проверьте, что документы распространяются на все эти
                товары.
              </span>
            </span>
          </label>
        )}
        {result && result.applied < items.length && (
          <Notice>
            Пропустим · {items.length - result.applied}. Предмет не выбран, не включён или не
            поддерживает все поля шаблона.
          </Notice>
        )}
        {template && (
          <details className="ot-text">
            <summary>Значения шаблона</summary>
            <ul className="ml-4 mt-2 list-disc">
              {Object.entries(template.values).map(([key, v]) => (
                <li key={key}>
                  {fields.find((f) => f.key === key)?.label ?? key} · {v}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </Modal>
  );
}
