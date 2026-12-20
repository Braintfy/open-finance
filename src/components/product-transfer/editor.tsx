// PURPOSE: Compare one immutable Ozon card with the editable WB plan. Show value origin, gaps and actual media order.
'use client';
import { useId, useMemo, useState } from 'react';
import { Check, ChevronUp, FileText, RotateCcw, Star, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { replaceTemplate, withSubject } from '@/lib/product-transfer/compare';
import { checkMarkingEdit } from '@/lib/product-transfer/fields';
import { planProduct } from '@/lib/product-transfer/planner';
import { changeFieldValue, noPermits, wouldMixPermit } from '@/lib/product-transfer/documents';
import { isTransferPhoto } from '@/lib/product-transfer/wb-photo';
import type {
  CatalogItem,
  FieldMap,
  PlanField,
  ProductEdit,
  SubjectInfo,
} from '@/lib/product-transfer/model';
import type { WbSubject } from '@/lib/product-transfer/wb-client';
import { Cancel, Modal, Notice, Photo, SubjectSearch } from './ui';
import { errorText } from './data';

const sources = {
  manual: ['Вручную', 'ot-good'],
  template: ['Шаблон', 'ot-template'],
  ozon: ['Ozon', 'ot-ozon'],
  empty: ['', ''],
  wb: ['Создаст WB', 'ot-muted'],
};
const groups = {
  main: 'Основная информация',
  dimensions: 'Габариты упаковки',
  documents: 'Документы и маркировка',
  attributes: 'Характеристики WB',
  size: 'Баркоды и размер',
};
const perProduct = new Set(['barcode', 'vendorCode', 'gtin', 'kizMarked']);
export type Directory = Record<number, SubjectInfo>;
export type Loader = (id: number) => Promise<SubjectInfo>;
export const isCommon = (key: string) => !perProduct.has(key);

function Field({
  field,
  manual,
  change,
  template,
  canReset,
}: {
  field: PlanField;
  manual: FieldMap;
  change: (key: string, value?: string) => void;
  template: boolean;
  canReset: boolean;
}) {
  const id = useId();
  const { label, key, hint, required, input, origin, choices } = field;
  const value = manual[key] ?? (template ? '' : field.value);
  const [originLabel, style] = sources[origin];
  const invalid = (!template || !!value) && field.issue;
  const issue = invalid || (!template && required && !value ? 'Обязательное поле' : '');
  const [focused, setFocused] = useState(false);
  const filtered = useMemo(() => {
    if (!choices || input === 'select' || !focused) return [];
    const query = value.trim().toLowerCase();
    return choices.filter((v) => v.toLowerCase().includes(query)).slice(0, 100);
  }, [choices, focused, input, value]);
  return (
    <div
      className={
        'min-w-0 space-y-1 ' +
        (input === 'textarea' || key === 'title' || key === 'docNumber' ? 'col-span-full' : '')
      }
    >
      <div className="flex min-h-6 flex-wrap items-center gap-1.5">
        <label htmlFor={id} className="mr-auto text-[13px] font-medium">
          {label}
          {required && !template && <span className="text-amber-600"> *</span>}
        </label>
        {!template && originLabel && <span className={'ot-pill ' + style}>{originLabel}</span>}
        {canReset && Object.hasOwn(manual, key) && (
          <Button
            size="icon-xs"
            variant="ghost"
            type="button"
            title={
              key.startsWith('docType')
                ? template
                  ? 'Убрать документ и его реквизиты'
                  : 'Сбросить вид документа и все его реквизиты'
                : template
                  ? 'Убрать поле'
                  : 'Вернуть исходное значение'
            }
            aria-label={'Сбросить — ' + label}
            onClick={() => change(key)}
          >
            <RotateCcw />
          </Button>
        )}
      </div>
      {input === 'select' ? (
        <select
          id={id}
          className="ot-input w-full"
          aria-invalid={!!issue}
          value={value}
          onChange={(e) => change(key, e.target.value)}
        >
          <option value="">Не указано</option>
          {value && !choices?.includes(value) && <option value={value}>{value}</option>}
          {choices
            ?.filter((item) => !template || item !== noPermits)
            .map((item) => (
              <option key={item}>{item}</option>
            ))}
        </select>
      ) : input === 'textarea' ? (
        <textarea
          id={id}
          className="ot-input w-full"
          value={value}
          aria-invalid={!!issue}
          rows={5}
          maxLength={100000}
          onChange={(e) => change(key, e.target.value)}
        />
      ) : (
        <input
          id={id}
          className="ot-input w-full"
          aria-invalid={!!issue}
          value={value}
          type={input === 'date' ? 'date' : 'text'}
          inputMode={input === 'number' ? 'decimal' : undefined}
          maxLength={100000}
          autoComplete="off"
          list={choices?.length ? id + '-values' : undefined}
          onChange={(e) => change(key, e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
      )}
      {!!filtered.length && (
        <datalist id={id + '-values'}>
          {filtered.map((v) => (
            <option value={v} key={v} />
          ))}
        </datalist>
      )}
      {issue && <div className="text-xs font-medium text-[var(--ot-warn)]">{issue}</div>}
      {hint && <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function FormFields({
  fields,
  manual,
  update,
  template = false,
  inherited,
}: {
  fields: PlanField[];
  manual: FieldMap;
  update: (v: FieldMap) => void;
  template?: boolean;
  inherited?: FieldMap;
}) {
  function change(key: string, value?: string) {
    update(changeFieldValue(manual, key, value, template, inherited));
  }
  return (
    <div className="space-y-5">
      {(Object.keys(groups) as PlanField['group'][]).map((group) => {
        const groupFields = fields.filter(
          (f) => f.group === group && (!template || isCommon(f.key)),
        );
        if (!groupFields.length) return null;
        const attention = groupFields.filter((f) => f.issue && (!template || manual[f.key])).length;
        return (
          <section key={group} className="space-y-3 border-t pt-4">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">{groups[group]}</h3>
              {!!attention && <span className="ot-pill ot-warning">Проверить · {attention}</span>}
            </div>
            {group === 'documents' && (
              <p className="text-xs text-muted-foreground">
                Сверьте документы с товаром и кодом ТН ВЭД или ОКПД 2. WB проверит их после
                отправки.
              </p>
            )}
            <div className="ot-pair">
              {groupFields.map((field) => (
                <Field
                  key={field.key}
                  {...{ field, manual, change, template }}
                  canReset={template || !wouldMixPermit(manual, field.key, inherited)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function Source({ item, unmapped }: { item: CatalogItem; unmapped: string[] }) {
  const p = item.product;
  return (
    <aside className="ot-text min-w-0 space-y-3 rounded-xl border bg-muted/40 p-4">
      <div className="flex items-center gap-2">
        <span className="ot-pill ot-ozon">Ozon</span>{' '}
        <span className="text-xs text-muted-foreground">Исходные данные</span>
      </div>
      <Photo url={p.photos[0]} large />
      <h3 className="font-semibold">{p.name || p.offerId}</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
        {[
          ['Артикул', p.offerId],
          ['SKU', p.sku],
          ['Категория', p.category],
          ['Статус', p.archived ? 'Архив' : p.status],
          ['Бренд', p.brand],
          ['Цена без акций', p.price === null ? '' : String(p.price) + ' ' + p.currency],
          ['Штрихкоды', p.barcodes.join(', ')],
          [
            'Упаковка',
            [p.lengthCm ?? '—', p.widthCm ?? '—', p.heightCm ?? '—'].join(' × ') + ' см',
          ],
          ['Вес брутто', p.weightKg === null ? '' : p.weightKg + ' кг'],
        ].map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground">{key}</dt>
            <dd>{value || '—'}</dd>
          </div>
        ))}
      </dl>
      <details>
        <summary>Описание</summary>
        <div className="mt-2 max-h-60 overflow-auto whitespace-pre-line text-xs">
          {p.description || 'Нет описания'}
        </div>
      </details>
      <details>
        <summary>Характеристики · {p.attributes.length}</summary>
        <div className="mt-2 max-h-80 space-y-2 overflow-auto text-xs">
          {p.attributes.map((a, i) => (
            <div key={i}>
              <span className="text-muted-foreground">{a.name}</span>
              <p>{a.values.join(' · ')}</p>
            </div>
          ))}
        </div>
      </details>
      {!!unmapped.length && (
        <details>
          <summary>Без соответствия · {unmapped.length}</summary>
          <p className="mt-2 text-xs text-muted-foreground">
            Эти характеристики Ozon не подставлены автоматически.
          </p>
          <div className="mt-2 max-h-72 space-y-2 overflow-auto text-xs">
            {p.attributes
              .filter((a) => unmapped.includes(a.name))
              .map((a, i) => (
                <p key={i}>
                  <b>{a.name}</b> · {a.values.join(' · ')}
                </p>
              ))}
          </div>
        </details>
      )}
    </aside>
  );
}

export function ProductEditor({
  item,
  initial,
  subjects,
  info,
  hint,
  load,
  today,
  save,
  close,
}: {
  item: CatalogItem;
  initial: ProductEdit;
  subjects: WbSubject[];
  info?: SubjectInfo;
  hint?: WbSubject;
  load: Loader;
  today: string;
  save: (v: ProductEdit) => void;
  close: () => void;
}) {
  const [edit, setEdit] = useState(initial);
  const [data, setData] = useState(info);
  const [choose, setChoose] = useState(!info);
  const [picked, setPicked] = useState(edit.subjectId ?? 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const plan = useMemo(
    () => planProduct(item.product, edit, data, today),
    [item, edit, data, today],
  );
  const [gaps, setGaps] = useState<Set<string> | null>(null);
  const stale = data
    ? Object.keys(edit.manual).filter(
        (key) => !plan.fields.some((f) => f.key === key) && edit.manual[key].trim(),
      )
    : [];
  async function assign() {
    setBusy(true);
    setError('');
    try {
      setData(await load(picked));
      setEdit(withSubject(edit, picked));
      setChoose(false);
      setGaps(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const selected = plan.photos;
  return (
    <Modal
      title={item.product.offerId || 'Карточка товара'}
      description="Слева оригинал Ozon, справа данные для Wildberries. Сохранение меняет только черновик."
      close={close}
      wide
      busy={busy}
      footer={
        <>
          <div className="mr-auto self-center text-xs">
            {plan.issues.length ? (
              <span className="ot-pill ot-warning">Нужно проверить · {plan.issues.length}</span>
            ) : (
              <span className="ot-pill ot-good">Поля заполнены</span>
            )}
          </div>
          <Cancel close={close} disabled={busy} />
          <Button className="ot-primary" disabled={busy || choose} onClick={() => save(edit)}>
            <Check />
            Сохранить в черновик
          </Button>
        </>
      }
    >
      <div className="ot-edit">
        <Source item={item} unmapped={plan.unmapped} />
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-start gap-2">
            <span className="ot-pill ot-template">Wildberries</span>
            <div className="min-w-0 flex-1">
              <div className="text-xs text-muted-foreground">Предмет WB</div>
              <div className="font-semibold">{data?.subject.name || 'Не выбран'}</div>
            </div>
            {!choose && (
              <Button variant="outline" size="sm" onClick={() => setChoose(true)}>
                Изменить предмет
              </Button>
            )}
          </div>
          {choose && (
            <div className="space-y-3 rounded-xl border p-3">
              <SubjectSearch
                subjects={subjects}
                current={picked}
                onSelect={setPicked}
                hint={hint}
              />
              {data && edit.subjectId !== picked && (
                <Notice>
                  При смене предмета будут сняты шаблон и правки, зависящие от предмета. Название,
                  цена, упаковка и фото сохранятся.
                </Notice>
              )}
              {error && <Notice tone="error">{error}</Notice>}
              <div className="flex flex-wrap justify-end gap-2">
                {data && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setChoose(false);
                      setPicked(edit.subjectId ?? 0);
                    }}
                  >
                    Назад
                  </Button>
                )}
                <Button className="ot-primary" disabled={!picked || busy} onClick={assign}>
                  {busy ? 'Загрузка…' : 'Выбрать предмет'}
                </Button>
              </div>
            </div>
          )}
          {edit.templateName && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="ot-pill ot-template">
                <FileText size={13} />
                {edit.templateName}
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setEdit(replaceTemplate(edit, undefined, data))}
              >
                <Trash2 />
                Снять шаблон
              </Button>
            </div>
          )}
          {!!stale.length && (
            <Notice>
              Эти поля больше не входят в требования WB · {stale.join(', ')}. Остальные правки
              сохранятся.
              <button
                type="button"
                className="ml-2 underline underline-offset-4"
                onClick={() => {
                  const manual = { ...edit.manual };
                  for (const key of stale) delete manual[key];
                  setEdit(checkMarkingEdit(edit, { ...edit, manual }, data));
                }}
              >
                Убрать устаревшие поля
              </button>
            </Notice>
          )}
          {!!plan.issues.length && (
            <Notice>
              <div className="font-medium">До отправки проверьте</div>
              <ul className="ml-4 mt-1 list-disc">
                {plan.issues.map((v, i) => (
                  <li key={i}>{v}</li>
                ))}
              </ul>
            </Notice>
          )}
          {!!plan.warnings.length && (
            <details className="ot-text">
              <summary>Подсказки · {plan.warnings.length}</summary>
              <ul className="ml-4 mt-1 list-disc text-xs leading-relaxed text-muted-foreground">
                {plan.warnings.map((v, i) => (
                  <li key={i}>{v}</li>
                ))}
              </ul>
            </details>
          )}
          {!choose && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>* Обязательные поля</span>
              <button
                className="font-medium text-foreground underline underline-offset-4"
                onClick={() =>
                  setGaps(
                    gaps
                      ? null
                      : new Set(plan.fields.filter((f) => f.issue || !f.value).map((f) => f.key)),
                  )
                }
              >
                {gaps ? 'Показать все поля' : 'Только незаполненные и ошибки'}
              </button>
            </div>
          )}
          <FormFields
            fields={
              gaps
                ? plan.fields.filter(
                    (f) =>
                      gaps.has(f.key) ||
                      f.issue ||
                      !f.value ||
                      (f.key.startsWith('docType') && f.origin === 'manual'),
                  )
                : plan.fields
            }
            manual={edit.manual}
            inherited={edit.template}
            update={(manual) => setEdit(checkMarkingEdit(edit, { ...edit, manual }, data))}
          />
          <section className="space-y-3 border-t pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">Фотографии · {selected.length} из 30</h3>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setEdit({ ...edit, photos: undefined })}
              >
                <RotateCcw />
                Как в Ozon
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Первое фото станет главным. WB получит ссылки на выбранные фотографии после создания
              карточки.
            </p>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(90px,1fr))] gap-2">
              {item.product.photos.map((url) => {
                const index = selected.indexOf(url);
                const allowed = isTransferPhoto(url);
                return (
                  <div className="min-w-0 space-y-1 rounded-lg border p-1" key={url}>
                    <Photo url={url} large />
                    <div className="flex items-center justify-between gap-1 px-1">
                      <label className="flex items-center gap-1 text-xs">
                        <input
                          type="checkbox"
                          className="ot-tick"
                          checked={index >= 0}
                          disabled={!allowed || (index < 0 && selected.length >= 30)}
                          aria-label={'Перенести фото ' + (item.product.photos.indexOf(url) + 1)}
                          onChange={() =>
                            setEdit({
                              ...edit,
                              photos:
                                index >= 0 ? selected.filter((u) => u !== url) : [...selected, url],
                            })
                          }
                        />
                        {!allowed ? 'Формат' : index >= 0 ? '№ ' + (index + 1) : '—'}
                      </label>
                      {index > 0 && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          title="Сделать главным"
                          aria-label={'Сделать главным фото ' + (index + 1)}
                          onClick={() =>
                            setEdit({
                              ...edit,
                              photos: [url, ...selected.filter((u) => u !== url)],
                            })
                          }
                        >
                          <ChevronUp />
                        </Button>
                      )}
                      {index === 0 && <Star size={14} aria-label="Главное фото" />}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </Modal>
  );
}
