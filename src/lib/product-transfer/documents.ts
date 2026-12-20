// PURPOSE: Prepare WB permits separately from characteristics. Never infer a seller attestation.
import type { AddField } from './fields';
import type { FieldMap, PlanField, ProductEdit } from './model';
import type { WbCharacteristic, WbDocument, WbUpload } from './wb-client';

// WB Content API, cards/upload, variants[].documents.items[].type. The directory
// exposes characteristic IDs, while the documents API accepts document types.
const permits = [
  { type: 2, name: 'Декларация', ids: [15001135, 15001137, 15001138] },
  { type: 1, name: 'Сертификат', ids: [15001136, 15001137, 15001138] },
  { type: 3, name: 'СГР', ids: [62945173, 15000785, 15004302] },
  { type: 4, name: 'РУ на медицинское изделие', ids: [15001574, 15002355, 15002356, 15002357] },
  { type: 5, name: 'РУ Республики Беларусь', ids: [15003071, 15003939] },
  { type: 7, name: 'Регистрация пестицида', ids: [15003924, 15003925] },
  { type: 8, name: 'Регистрация агрохимиката', ids: [15003920, 15003921] },
  { type: 9, name: 'РУ на лекарственный препарат', ids: [1897013, 15004284] },
];
const permitIds = new Set(permits.flatMap((permit) => permit.ids));
export const isDocumentField = (field: WbCharacteristic) => permitIds.has(field.id);
export const noPermits = 'Документы не требуются';
export function permitName(type: number): string {
  return permits.find((permit) => permit.type === type)?.name ?? 'Документ WB № ' + type;
}

const details = [
  'docNumber',
  'docStart',
  'docEnd',
  'docEndless',
  'docTradeName',
  'docProductNumber',
  'docApplicant',
];
const permitKey = new RegExp('^(?:docType|' + details.join('|') + ')(\\d*)$');

// Restoring just one inherited field can combine a new number with a previous
// permit's dates. Offer a whole-slot reset if other manual details differ.
export function wouldMixPermit(values: FieldMap, key: string, inherited: FieldMap = {}) {
  if (!inherited[key]?.trim()) return false;
  const slot = key.match(permitKey);
  if (!slot || key.startsWith('docType')) return false;
  const typeKey = 'docType' + slot[1];
  if (!Object.hasOwn(values, typeKey)) return false;
  if (values[typeKey]?.trim() !== inherited[typeKey]?.trim()) return true;
  return details.some((name) => {
    const other = name + slot[1];
    return (
      other !== key &&
      Object.hasOwn(values, other) &&
      values[other].trim() !== (inherited[other]?.trim() ?? '')
    );
  });
}

// The form stores only overrides. An empty manual value masks an inherited field,
// while removing the override restores the original value.
export function changeFieldValue(
  values: FieldMap,
  key: string,
  value: string | undefined,
  template: boolean,
  inherited: FieldMap = {},
): FieldMap {
  const next = { ...values };
  if (value === undefined || (template && !value)) delete next[key];
  else next[key] = value;

  const slot = key.match(permitKey);
  if (!slot) return next;
  const typeKey = 'docType' + slot[1];
  const fallback = template ? '' : (inherited[typeKey]?.trim() ?? '');
  if (key !== typeKey) {
    if (!template && value === undefined && wouldMixPermit(values, key, inherited)) next[key] = '';
    // A later bulk template replacement must not turn a manual declaration
    // number into a certificate number. Blank masks have no details to bind.
    if (fallback && value?.trim() && !Object.hasOwn(next, typeKey)) next[typeKey] = fallback;
    return next;
  }
  const before = (values[key] ?? fallback).trim();
  const after = (next[key] ?? fallback).trim();
  // A reset releases the binding and all its overrides together, even when
  // the inherited type currently matches. Selecting the same type is a no-op.
  if (before === after && (value !== undefined || !Object.hasOwn(values, key))) return next;
  // Changing back to the template's type restores its matching set of details.
  // Otherwise mask inherited values so they cannot silently reappear in the new slot.
  for (const detail of details) {
    const name = detail + slot[1];
    if (!template && (!fallback || after !== fallback) && inherited[name]?.trim()) next[name] = '';
    else delete next[name];
  }
  return next;
}

// Once a seller edits any part of a permit, a bulk change must not give that
// number dates or registry details from a different document in the same slot.
// An explicit blank also protects a deliberately cleared individual value.
export function preservePermitSlots(
  manual: FieldMap,
  previous: FieldMap,
  incoming: FieldMap,
): FieldMap {
  const slots = new Set<string>();
  for (const key of Object.keys(manual)) {
    const match = key.match(permitKey);
    if (match) slots.add(match[1]);
  }
  if (!slots.size) return manual;
  const next = { ...manual };
  for (const suffix of slots) {
    const typeKey = 'docType' + suffix;
    const type = manual[typeKey]?.trim();
    const from = previous[typeKey]?.trim();
    const to = incoming[typeKey]?.trim();
    const changed = [typeKey, ...details.map((name) => name + suffix)].some(
      (key) => previous[key] !== incoming[key],
    );
    if (!changed) continue;
    // A type selected in advance without any details can still receive its
    // first matching template. A partial manual permit must remain partial.
    const editedDetails = details.some((name) => Object.hasOwn(manual, name + suffix));
    if (type && type === to && !from && !editedDetails) continue;
    if (!Object.hasOwn(manual, typeKey)) {
      // Unbound legacy details have no trustworthy type. Do not reinterpret them.
      next[typeKey] = details.some((key) => manual[key + suffix]?.trim()) ? '' : (from ?? '');
    }
    const retain = next[typeKey]?.trim() === from && !!from && (!to || from === to);
    for (const name of details) {
      const key = name + suffix;
      if (Object.hasOwn(manual, key)) continue;
      if (retain && previous[key]?.trim()) next[key] = previous[key];
      else if (incoming[key]?.trim()) next[key] = '';
    }
  }
  return next;
}

function isoDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function validateDates(start: PlanField, end: PlanField, endless: PlanField, today: string) {
  if (start.value && !isoDate(start.value)) start.issue = 'Некорректная дата начала действия.';
  else if (start.value > today) start.issue = 'Документ пока не вступил в силу.';
  if (end.value && !isoDate(end.value)) end.issue = 'Некорректная дата окончания действия.';
  else if (end.value && endless.value === 'Да')
    end.issue = 'Для бессрочного документа очистите дату окончания.';
  else if (end.value && end.value < start.value) end.issue = 'Дата окончания раньше даты начала.';
  else if (end.value && end.value < today) end.issue = 'Срок действия документа истёк.';
  if (endless.value && !['Да', 'Нет'].includes(endless.value))
    endless.issue = 'Выберите «Да» или «Нет».';
}

type Documents = WbUpload['variants'][number]['documents'];

export function planDocuments(
  edit: ProductEdit,
  definitions: WbCharacteristic[],
  add: AddField,
  today: string,
  warnings: string[],
): Documents {
  const allowed = permits.filter((permit) => definitions.some((d) => permit.ids.includes(d.id)));
  const required = definitions.filter((d) => d.required);
  const keys = [...Object.keys(edit.manual), ...Object.keys(edit.template)];
  const slots = new Set<number>();
  for (const key of keys) {
    const match = key.match(permitKey);
    if (match && (edit.manual[key] ?? edit.template[key])?.trim()) {
      slots.add(Number(match[1] || 1));
    }
  }
  if (!allowed.length && !slots.size) return;
  const choices = allowed.map((permit) => permit.name);
  const items: WbDocument[] = [];
  let first: PlanField | undefined;
  let exclude = false;
  const last = Math.max(1, ...slots);
  // Keep the next type selector visible without filling the page with empty
  // sections. A stale override remains editable, even if its type changed.
  const visible = Math.min(60, last + (slots.has(last) ? 1 : 0));
  for (let i = 1; i <= visible; i++) {
    const suffix = i === 1 ? '' : String(i);
    const label = (text: string) => (i === 1 ? text : text + ' · ' + i);
    const templateType = edit.template['docType' + suffix]?.trim();
    const override = edit.manual['docType' + suffix]?.trim();
    const field = (key: string, name: string, extra: Partial<PlanField> = {}) => {
      const result = add({ group: 'documents', key: key + suffix, label: label(name), ...extra });
      // A newly chosen type must never inherit a different permit's number,
      // validity dates or registry details, even after editing just the number.
      if (result.origin === 'template' && override && override !== templateType)
        result.issue =
          'В шаблоне другой вид документа. Укажите значение вручную или очистите поле.';
      return result;
    };
    const chosen = field('docType', i === 1 ? 'Вид документа' : 'Ещё один документ', {
      choices: i === 1 && !required.length ? [...choices, noPermits] : choices,
      input: 'select',
      required: i === 1 && required.length > 0,
      hint:
        i === 1
          ? 'Проверьте, какие документы нужны именно этому товару. Типы доступны по справочнику WB.'
          : undefined,
    });
    if (i === 1) first = chosen;
    if (i === 1 && chosen.value === noPermits) {
      exclude = true;
      if (required.length) chosen.issue = 'Для предмета WB требуется документ.';
      else
        warnings.push('Вы подтверждаете WB, что разрешительные документы для товара не требуются.');
    }
    const permit = allowed.find((option) => option.name === chosen.value);
    // Older drafts may have a manual number with no record of the type it
    // belonged to. Do not silently reinterpret it under the current template.
    if (permit && !override && details.some((name) => edit.manual[name + suffix]?.trim()))
      chosen.issue = 'Проверьте реквизиты без привязки к виду документа. Измените их или сбросьте.';
    const active = (key: string) =>
      !!(edit.manual[key + suffix] ?? edit.template[key + suffix])?.trim();
    const hasDetails = details.some(active);
    if (!permit && !hasDetails && !chosen.value) continue;
    if (chosen.value && !permit && !(exclude && i === 1)) {
      chosen.issue = 'Этот вид документа недоступен для выбранного предмета WB.';
    }
    if (hasDetails && !permit) {
      chosen.issue ??= 'Выберите вид документа или очистите его реквизиты.';
    }
    if (exclude && !hasDetails && i === 1 && last === 1) break;
    if (!permit && !hasDetails) continue;
    const type = permit?.type;
    const number = field('docNumber', 'Номер документа', {
      required: !!type,
      hint: 'Перенесите номер точно из реестра, сохраняя буквы, пробелы и знаки.',
    });
    const item: WbDocument = { type: type ?? 0, number: number.value };
    if (
      override &&
      templateType &&
      details.some((name) => {
        const key = name + suffix;
        return (
          Object.hasOwn(edit.manual, key) && (edit.manual[key] || '') !== (edit.template[key] || '')
        );
      })
    ) {
      chosen.hint =
        'У документа есть ручные правки. Чтобы вернуть реквизиты из шаблона, сбросьте вид документа целиком.';
    }
    // Old drafts and applied templates can still contain fields from a different
    // permit. Show only the stale fields to clear, never include them in the payload.
    const detail = (
      applicable: boolean,
      key: string,
      name: string,
      extra: Partial<PlanField> = {},
    ) => {
      if (applicable) return field(key, name, extra);
      if (active(key)) {
        const stale = field(key, name, { input: extra.input, choices: extra.choices });
        stale.issue ??= 'Поле не подходит для выбранного вида документа. Очистите его.';
      }
    };
    const tradeName = detail(type === 3, 'docTradeName', 'Торговое наименование', {
      required: true,
      hint: 'Укажите полное наименование продукции из реестра СГР.',
    });
    if (tradeName?.value) item.tradeName = tradeName.value;
    const applicant = detail(type === 4, 'docApplicant', 'Представитель изготовителя', {
      required: true,
    });
    if (applicant?.value) item.applicant = applicant.value;
    const extraNumber = detail(
      type === 4 || type === 9,
      'docProductNumber',
      'Дополнительный номер документа',
    );
    if (extraNumber?.value) item.productNumber = extraNumber.value;
    const dated = type === 1 || type === 2 || type === 4;
    const acceptsDates = !!type && type !== 3;
    const start = detail(acceptsDates, 'docStart', 'Действует с', {
      input: 'date',
      required: dated || active('docEnd'),
    });
    const endless = detail(acceptsDates, 'docEndless', 'Бессрочный документ', {
      input: 'select',
      choices: ['Да', 'Нет'],
    });
    const end = detail(acceptsDates, 'docEnd', 'Действует до', {
      input: 'date',
      required: endless?.value !== 'Да' && (dated || !!start?.value || endless?.value === 'Нет'),
    });
    if (start && end && endless) {
      validateDates(start, end, endless, today);
      if (start.value) item.startDate = start.value + 'T00:00:00Z';
      if (end.value) item.endDate = end.value + 'T00:00:00Z';
      if (start.value || end.value || endless.value) item.isEndless = endless.value === 'Да';
    }
    if (!permit) continue;
    if (items.some((other) => other.type === type && other.number === item.number)) {
      number.issue = 'Этот документ уже указан в карточке.';
    }
    items.push(item);
  }
  if (!first) return;
  if (
    last > 60 ||
    items.filter((d) => d.type <= 2).length > 40 ||
    items.filter((d) => d.type === 3).length > 20
  )
    first.issue = 'Проверьте лимит WB. До 40 сертификатов и деклараций, до 20 СГР.';
  if (exclude && items.length)
    first.issue = 'Нельзя одновременно отправить документы и заявить об их отсутствии.';
  const missing = required.filter(
    (definition) =>
      !items.some((item) =>
        permits.some((p) => p.type === item.type && p.ids.includes(definition.id)),
      ),
  );
  if (missing.length)
    first.issue ??=
      'Заполните обязательные данные WB — ' + missing.map((d) => d.name).join(', ') + '.';
  if (exclude) return { excludeDocuments: true };
  if (items.length) return { items, excludeDocuments: false };
  if (!required.length)
    warnings.push('Документы не выбраны. Проверьте, требуются ли они для этого товара.');
}
