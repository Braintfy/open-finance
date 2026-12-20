// PURPOSE: Resolve field provenance and conservatively match Ozon attributes to a WB subject.
import type { PlanField, ProductEdit, SubjectInfo } from './model';
import type { SourceProduct } from './ozon-catalog';
import type { WbCharacteristic, WbUpload } from './wb-client';

type SourceAttribute = SourceProduct['attributes'][number];
type WbValues = WbUpload['variants'][number]['characteristics'];
type FieldDefinition = Omit<PlanField, 'origin' | 'value' | 'required'> & { required?: boolean };
export type AddField = (definition: FieldDefinition, automatic?: string) => PlanField;

export function fieldBuilder(edit: ProductEdit, fields: PlanField[]): AddField {
  return ({ required = false, ...definition }, automatic = '') => {
    const { key } = definition;
    const fallback = edit.template[key]?.trim();
    const manual = Object.hasOwn(edit.manual, key);
    const template = !!fallback && (edit.replace || !automatic.trim());
    const field: PlanField = {
      ...definition,
      required,
      // An intentional blank is a valid override (e.g. request a WB barcode).
      value: manual ? edit.manual[key].trim() : template ? fallback : automatic.trim(),
      origin: manual ? 'manual' : template ? 'template' : automatic.trim() ? 'ozon' : 'empty',
    };
    fields.push(field);
    return field;
  };
}

export const splitValues = (value: string) =>
  value
    .split(';')
    .map((v) => v.trim())
    .filter(Boolean);

export function decimal(text: string): number | undefined {
  if (!/^-?\d+(?:[.,]\d+)?$/.test(text)) return;
  const n = Number(text.replace(',', '.'));
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : undefined;
}

function normalized(name: string) {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{Letter}\d]+/gu, ' ')
    .trim();
}

const aliases = [
  [
    'страна производства',
    'страна изготовитель',
    'страна происхождения',
    'страна изготовления',
    'страна производитель',
  ],
  ['цвет', 'цвет товара', 'основной цвет'],
  ['состав', 'состав продукта', 'состав товара', 'ингредиенты'],
  ['срок годности', 'срок годности товара'],
  [
    'количество капсул таблеток',
    'количество капсул',
    'количество таблеток',
    'количество капсул в упаковке',
    'количество таблеток в упаковке',
  ],
  ['количество предметов в упаковке', 'количество в упаковке', 'количество штук в упаковке'],
  ['вес товара без упаковки', 'вес без упаковки', 'масса нетто', 'вес нетто', 'вес товара'],
  ['объем', 'объем товара', 'объем продукта'],
  [
    'тн вэд',
    'тнвэд',
    'код тн вэд',
    'код тнвэд',
    'код тн вэд еаэс',
    'тн вэд еаэс',
    'код тнвэд еаэс',
    'тнвэд еаэс',
  ],
  ['окпд 2', 'окпд2', 'код окпд 2', 'код окпд2'],
  ['ндс', 'ставка ндс'],
];
const concepts = new Map(
  aliases.flatMap((group) => group.map((name) => [name, group[0]] as const)),
);

type Measure = { family: string; scale: number; symbol: string };
const measures = new Map<string, Measure>();
function unit(family: string, scale: number, symbol: string, ...aliases: string[]) {
  for (const name of [symbol, ...aliases])
    measures.set(normalized(name), { family, scale, symbol });
}
unit('mass', 0.001, 'мг', 'mg');
unit('mass', 1, 'г', 'g', 'гр', 'грамм', 'граммов');
unit('mass', 1000, 'кг', 'kg');
unit('volume', 1, 'мл', 'ml');
unit('volume', 1000, 'л', 'l');
unit('length', 1, 'мм', 'mm');
unit('length', 10, 'см', 'cm');
unit('length', 1000, 'м', 'm');
unit('count', 1, 'шт.', 'штук', 'штуки', 'штука', 'pcs');
unit('days', 1, 'дн.', 'сут', 'суток', 'день', 'дня', 'дней', 'дни', 'сутки', 'днях');
unit('months', 1, 'мес.', 'месяц', 'месяца', 'месяцев', 'месяцы', 'месяцах');
unit('years', 1, 'года', 'год', 'лет', 'годы', 'годах');
unit('energy', 1, 'ккал');
unit('percent', 1, 'процент', 'процентов');

function measure(name = ''): Measure | undefined {
  return measures.get(name.trim() === '%' ? 'процент' : normalized(name));
}

function label(name: string) {
  const index = Math.max(name.lastIndexOf(','), name.lastIndexOf('('));
  const suffix =
    index < 0
      ? undefined
      : measure(
          name
            .slice(index + 1)
            .trim()
            .replace(/\)$/, ''),
        );
  const raw = normalized(suffix ? name.slice(0, index) : name);
  const expiry = !suffix && /^(срок годности(?: товара)?) в (днях|месяцах|годах)$/.exec(raw);
  if (expiry) return { raw: expiry[1], concept: 'срок годности', unit: measure(expiry[2]) };
  return { raw, concept: concepts.get(raw) ?? raw, unit: suffix || undefined };
}

export function codeField(name: string) {
  return label(name).concept;
}

export function tnvedFields(info: SubjectInfo | undefined) {
  return info?.fields.filter((f) => codeField(f.name) === 'тн вэд') ?? [];
}

// Show the exact outgoing codes, including dictionary spelling and leading zeroes.
export function outgoingTnved(info: SubjectInfo | undefined, values: WbValues): string[] {
  const ids = new Set(tnvedFields(info).map((field) => field.id));
  return values
    .filter((entry) => ids.has(entry.id))
    .flatMap((entry) => (typeof entry.value === 'number' ? [String(entry.value)] : entry.value));
}

// A seller's answer covers one set of product identifiers. If a directory
// isn't available, conservatively treat any changed characteristic as relevant.
export function checkMarkingEdit(
  previous: ProductEdit,
  next: ProductEdit,
  info?: SubjectInfo,
): ProductEdit {
  const answer = previous.manual.kizMarked;
  if (!answer || answer !== next.manual.kizMarked) return next;
  const keys = info
    ? tnvedFields(info).map((f) => 'c' + f.id)
    : [
        ...new Set(
          [previous.manual, next.manual, previous.template, next.template].flatMap(Object.keys),
        ),
      ].filter((key) => /^c\d+$/.test(key));
  const changed = ['barcode', 'gtin', 'vendorCode', ...keys].some((key) => {
    if (previous.manual[key] !== next.manual[key]) return true;
    if (Object.hasOwn(next.manual, key)) return false;
    return (
      previous.template[key] !== next.template[key] ||
      (!!next.template[key] && !!previous.replace !== !!next.replace)
    );
  });
  if (!changed) return next;
  const manual = { ...next.manual };
  delete manual.kizMarked;
  return { ...next, manual };
}

// existNamedField=true is never serialized as a characteristic. Match only
// schema-backed fields, independent of e.g. weightBrutto's display unit.
const namedKeys = new Map<string, string>([
  ['бренд', 'brand'],
  ['наименование', 'title'],
  ['наименование товара', 'title'],
  ['название товара', 'title'],
  ['описание', 'description'],
  ['описание товара', 'description'],
  ['артикул продавца', 'vendorCode'],
  ['артикул поставщика', 'vendorCode'],
  ['цена', 'price'],
  ['цена товара', 'price'],
  ['баркод', 'barcode'],
  ['баркоды', 'barcode'],
  ['российский размер', 'wbSize'],
  ['размер', 'techSize'],
  ['размер товара', 'techSize'],
  ['длина упаковки', 'length'],
  ['ширина упаковки', 'width'],
  ['высота упаковки', 'height'],
  ['вес с упаковкой', 'weight'],
  ['вес товара с упаковкой', 'weight'],
  ['вес брутто', 'weight'],
  ['дополнительный gtin', 'gtin'],
  ['gtin', 'gtin'],
]);

export function namedKey(field: WbCharacteristic) {
  return namedKeys.get(label(field.name).raw);
}

function convert(value: string, source?: Measure, target?: Measure) {
  const match = value.trim().match(/^(-?\d+(?:[.,]\d+)?)([^\d]*)$/);
  if (!match) return;
  const explicit = measure(match[2]);
  if (match[2] && !explicit) return;
  if (source && explicit && (source.family !== explicit.family || source.scale !== explicit.scale))
    return;
  const from = explicit ?? source;
  const number = decimal(match[1]);
  if (number === undefined || from?.family !== target?.family) return;
  const factor = (from?.scale ?? 1) / (target?.scale ?? 1);
  return String(factor === 1 ? number : Number((number * factor).toPrecision(15)));
}

function prepare(source: SourceAttribute, field: WbCharacteristic) {
  const from = label(source.name).unit;
  const to = label(field.name);
  const unitName = measure(field.unit);
  const target =
    unitName ?? to.unit ?? (to.concept.startsWith('количество ') ? measure('шт.') : undefined);
  // Do not silently copy 12 months into a field measured in days, a gross
  // weight into a net field, or a bare number into an unfamiliar unit.
  if (field.unit && !unitName) return;
  if (
    to.unit &&
    unitName &&
    (to.unit.family !== unitName.family || unitName.scale !== to.unit.scale)
  )
    return;
  const prepared: string[] = [];
  for (const raw of source.values) {
    const value = raw.trim();
    if (!value) continue;
    if (field.type === 1 && !target) {
      if (!from || !/^-?\d+(?:[.,]\d+)?$/.test(value)) prepared.push(value);
      else if (from.family === 'count') prepared.push(value);
      else if (
        to.concept === 'срок годности' &&
        ['months', 'days', 'years'].includes(from.family)
      ) {
        prepared.push(value + ' ' + (from.family === 'years' ? 'г.' : from.symbol));
      } else return;
    } else {
      // An explicit count such as «Количество капсул» is already in pieces.
      const count = target?.family === 'count' && to.concept.startsWith('количество ');
      const number = convert(value, from ?? (count ? target : undefined), target);
      if (number === undefined) return;
      prepared.push(number);
    }
  }
  return prepared.join('; ');
}

function dictionaryKey(text: string, concept: string) {
  const canonical = text.toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ').trim();
  return concept === 'тн вэд' ? canonical.replace(/[.\s]/g, '') : canonical;
}

function canonicalValues(values: string[], choices: string[], concept: string) {
  if (values.length === 1 && choices.includes(values[0])) return values;
  const exact = new Set(choices);
  const options = new Map<string, string | undefined>();
  for (const option of exact) {
    const key = dictionaryKey(option, concept);
    // Differences in case or punctuation can hide several distinct labels.
    options.set(key, options.has(key) ? undefined : option);
  }
  return values.map((value) =>
    exact.has(value) ? value : options.get(dictionaryKey(value, concept)),
  );
}

export function mapCharacteristics(
  product: SourceProduct,
  subject: SubjectInfo,
  generic: WbCharacteristic[],
  add: AddField,
  warnings: string[],
): { characteristics: WbValues; unmapped: string[] } {
  const characteristics: WbValues = [];
  const source = new Map<string, { raw: string; attr: SourceAttribute }[]>();
  for (const attr of product.attributes) {
    const { raw, concept } = label(attr.name);
    const candidates = source.get(concept) ?? [];
    candidates.push({ raw, attr });
    source.set(concept, candidates);
  }
  const used = new Set<SourceAttribute>();
  for (const item of generic) {
    const { raw, concept } = label(item.name);
    let candidates = source.get(concept) ?? [];
    // A combined WB field accepts either form. A field specific to tablets
    // must not silently receive the number of capsules, or vice versa.
    if (concept === 'количество капсул таблеток' && raw !== concept) {
      const form = raw.includes('капсул') ? 'капсул' : 'таблеток';
      candidates = candidates.filter((entry) => entry.raw !== concept && entry.raw.includes(form));
    }
    const same = candidates.filter((entry) => entry.raw === raw);
    const matches = same.length ? same : candidates;
    const candidate = matches.length === 1 ? matches[0].attr : undefined;
    const automatic = candidate && prepare(candidate, item);
    const numeric = item.type === 4;
    const choices = subject.dictionaries?.[String(item.id)];
    const title = item.name + (item.unit && !label(item.name).unit ? ' (' + item.unit + ')' : '');
    const hints = [
      item.popular && !item.required && 'WB рекомендует заполнить.',
      numeric
        ? 'Одно число без единиц.'
        : item.maxCount === 1
          ? 'Одно значение.'
          : 'Разделяйте значения знаком «;».' +
            (item.maxCount ? ' Максимум ' + item.maxCount + '.' : ''),
      choices?.length && 'Выберите из справочника WB.',
      matches.length > 1 && 'У Ozon несколько похожих полей. Выберите значение вручную.',
      candidate && !automatic && 'Сверьте единицы и формат поля «' + candidate.name + '» в Ozon.',
      candidate && automatic && 'Поле в Ozon — «' + candidate.name + '».',
    ];
    const field = add(
      {
        key: 'c' + item.id,
        label: title,
        group: 'attributes',
        required: item.required,
        input: numeric ? 'number' : 'text',
        choices,
        hint: hints.filter(Boolean).join(' '),
      },
      automatic,
    );
    if (field.origin === 'ozon' && candidate) used.add(candidate);
    if (!field.value) {
      if (item.required || matches.length) {
        if (matches.length > 1) warnings.push(title + ' — у Ozon неоднозначное соответствие.');
        if (candidate && !automatic) warnings.push(title + ' — проверьте единицы и формат в Ozon.');
      }
      continue;
    }
    // A single text can itself contain punctuation, for example a composition
    // or packing list. Do not turn it into several WB entries or silently
    // combine several distinct Ozon entries to bypass the directory limit.
    const single = !numeric && item.maxCount === 1;
    if (single && field.origin === 'ozon' && candidate && candidate.values.length > 1) {
      field.issue = 'У Ozon несколько значений. Укажите одно значение для WB.';
      continue;
    }
    const values = single ? [field.value] : splitValues(field.value);
    if (!values.length) {
      field.issue = 'Заполните значение или очистите поле.';
      continue;
    }
    if (numeric && values.length > 1) {
      field.issue = 'Нужно одно число без единиц измерения.';
      continue;
    }
    if (!numeric && item.maxCount && values.length > item.maxCount) {
      field.issue = 'Превышен лимит значений WB (' + item.maxCount + ').';
      continue;
    }
    if (choices) {
      if (!choices.length) {
        field.issue = 'Справочник WB пуст. Проверьте предмет или очистите поле.';
        continue;
      }
      const mapped = canonicalValues(values, choices, concept);
      if (mapped.some((v) => !v)) {
        field.issue = 'Используйте значение из справочника WB.';
        continue;
      }
      field.value = mapped.join('; ');
    }
    if (numeric) {
      const n = decimal(field.value);
      if (n === undefined) field.issue = 'Нужно одно число без единиц измерения.';
      else if (concept.startsWith('количество ') && (n < 0 || !Number.isSafeInteger(n)))
        field.issue = 'Введите целое неотрицательное количество.';
      else characteristics.push({ id: item.id, value: n });
    } else
      characteristics.push({
        id: item.id,
        value: single ? [field.value] : splitValues(field.value),
      });
  }
  const unmapped = product.attributes
    .filter(
      (attr) =>
        !used.has(attr) &&
        !/^(?:бренд|торговая марка|название(?: товара)?|аннотация|описание(?: товара)?|тип(?: товара)?)$/i.test(
          attr.name,
        ),
    )
    .map((attr) => attr.name);
  // A different directory order must not change the user-approved payload.
  characteristics.sort((a, b) => a.id - b.id);
  return { characteristics, unmapped };
}
