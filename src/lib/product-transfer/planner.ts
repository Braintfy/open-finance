// PURPOSE: Build the same WB card preview and payload in the browser and on the server. No IO.
import { isDocumentField, planDocuments } from './documents';
import {
  codeField,
  decimal,
  fieldBuilder,
  mapCharacteristics,
  namedKey,
  outgoingTnved,
  splitValues,
  type AddField,
} from './fields';
import type { PlanField, ProductEdit, ProductPlan, SubjectInfo } from './model';
import type { SourceProduct } from './ozon-catalog';
import type { WbCharacteristic, WbUpload } from './wb-client';
import { isTransferPhoto } from './wb-photo';

const barcodePattern = /^[a-z0-9/*+@№%&$!=(){}[\]-]{1,30}$/i;
const internalCode = /^(?:ozn|ozon)/i;
const code = (s = '') => s.replace(/[.\s]/g, '');

function validGtin(text: string) {
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(text) || /^0+$/.test(text)) return false;
  return (
    [...text]
      .reverse()
      .reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) %
      10 ===
    0
  );
}

function maxLength(field: PlanField, max: number) {
  const count = field.value.length;
  if (count > max) field.issue = 'Сократите до ' + max + ' символов. Сейчас ' + count + '.';
}

function mainFields(product: SourceProduct, add: AddField, warnings: string[]) {
  const article = add(
    {
      key: 'vendorCode',
      label: 'Артикул продавца',
      group: 'main',
      required: true,
      hint: 'До 72 символов. Артикул WB появится после создания.',
    },
    product.offerId,
  );
  const title = add(
    {
      key: 'title',
      label: 'Наименование',
      group: 'main',
      required: true,
      hint: 'До 60 символов. Текст не обрезается автоматически.',
    },
    product.name,
  );
  const brand = add(
    {
      key: 'brand',
      label: 'Бренд',
      group: 'main',
      hint: 'Сверьте написание бренда со справочником WB.',
    },
    product.brand,
  );
  const description = add(
    {
      key: 'description',
      label: 'Описание',
      group: 'main',
      input: 'textarea',
      hint: 'Лимит зависит от категории. Исключите ссылки и упоминания площадок.',
    },
    product.description,
  );
  maxLength(article, 72);
  maxLength(title, 60);
  maxLength(description, 5000);
  if (description.value.length > 1000 && !description.issue)
    warnings.push(
      'Сверьте лимит описания для предмета WB. Он составляет от 1 000 до 5 000 символов.',
    );
  if (!description.value) warnings.push('Описание пустое.');
  if (
    /(?:https?:\/\/|www\.|(?:^|[^\p{Letter}])(?:ozon|wildberries|озон(?:а|е)?)(?:$|[^\p{Letter}]))/iu.test(
      description.value,
    )
  )
    warnings.push('Проверьте ссылки и названия площадок в описании.');
  const amount =
    product.currency === 'RUB' && product.price !== null && product.price > 0
      ? product.price
      : null;
  const price = add(
    {
      key: 'price',
      label: 'Цена WB, ₽',
      group: 'main',
      input: 'number',
      required: true,
      hint: 'Целые рубли до скидок WB. Проверьте цену продавца перед отправкой.',
    },
    amount === null ? '' : String(Math.round(amount)),
  );
  if (product.price !== null && product.currency !== 'RUB')
    warnings.push('Валюта Ozon отличается от RUB или не указана. Проверьте цену WB в рублях.');
  if (price.origin === 'ozon' && amount !== null && !Number.isInteger(amount))
    warnings.push('Цена Ozon ' + amount + ' ₽ округлена до целых рублей.');
  const rubles = decimal(price.value) ?? 0;
  if (price.value && (!Number.isSafeInteger(rubles) || rubles <= 0))
    price.issue = 'Укажите целое положительное число рублей.';
  return {
    vendorCode: article.value,
    title: title.value,
    ...(brand.value && { brand: brand.value }),
    ...(description.value && { description: description.value }),
    rubles,
  };
}

function dimensions(product: SourceProduct, add: AddField, warnings: string[]) {
  const converted: string[] = [];
  function measurement(key: string, label: string, source: number | null) {
    const mass = key === 'weight';
    const factor = mass ? 1000 : 1;
    const original = source !== null && Number.isFinite(source) && source > 0 ? source : null;
    // Remove binary rounding noise (e.g. 1.001 * 1000) before rounding the
    // shipping measurement up to the precision accepted by the API.
    const rounded =
      original === null ? null : Math.ceil(Number((original * factor).toPrecision(15))) / factor;
    const field = add(
      {
        key,
        label,
        group: 'dimensions',
        input: 'number',
        required: true,
        hint: mass
          ? 'С упаковкой, до трёх знаков после запятой.'
          : 'Измерьте упаковку в целых сантиметрах.',
      },
      rounded === null ? '' : String(rounded),
    );
    if (field.origin === 'ozon' && original !== rounded)
      converted.push(label + ' — ' + original + ' → ' + rounded);
    const n = decimal(field.value) ?? 0;
    if (
      field.value &&
      (n <= 0 || (mass ? !/^\d+(?:[.,]\d{1,3})?$/.test(field.value) : !Number.isSafeInteger(n)))
    )
      field.issue = mass
        ? 'Укажите положительный вес в кг с точностью до грамма.'
        : 'Укажите целое положительное число сантиметров.';
    return n;
  }
  const result = {
    length: measurement('length', 'Длина, см', product.lengthCm),
    width: measurement('width', 'Ширина, см', product.widthCm),
    height: measurement('height', 'Высота, см', product.heightCm),
    weightBrutto: measurement('weight', 'Вес с упаковкой, кг', product.weightKg),
  };
  if (converted.length) warnings.push('Округлено вверх. ' + converted.join('. ') + '.');
  return result;
}

function sizeFields(product: SourceProduct, add: AddField, warnings: string[]) {
  const codes = [
    ...new Set(
      product.barcodes
        .map((s) => s.trim())
        .filter(
          (value) =>
            barcodePattern.test(value) && !internalCode.test(value) && value !== product.sku,
        ),
    ),
  ];
  if (codes.length < product.barcodes.length)
    warnings.push('Служебные коды Ozon, повторы и неподходящие баркоды не переносятся.');
  const barcode = add(
    {
      key: 'barcode',
      label: 'Баркод',
      group: 'size',
      hint: 'Сверьте с упаковкой. Для нескольких кодов используйте «;». Пустое поле означает генерацию WB.',
    },
    codes.join('; '),
  );
  const skus = splitValues(barcode.value);
  if (!barcode.value) {
    if (barcode.origin === 'empty') barcode.origin = 'wb';
    warnings.push('Баркод сгенерирует WB. Проверьте этикетку перед поставкой.');
  } else if (
    !skus.length ||
    skus.some((c) => !barcodePattern.test(c) || internalCode.test(c) || c === product.sku)
  ) {
    barcode.issue = 'До 30 знаков без пробелов, кириллицы и служебных кодов Ozon.';
  } else if (new Set(skus).size !== skus.length) barcode.issue = 'Уберите повторяющиеся баркоды.';
  const gtin = add({
    key: 'gtin',
    label: 'Дополнительный GTIN',
    group: 'size',
    hint: 'Только для продавцов из РФ, если GTIN уже используется в баркодах другой карточки.',
  });
  if (gtin.value && !validGtin(gtin.value))
    gtin.issue = 'Проверьте цифры и контрольную цифру GTIN.';
  else if (gtin.value && skus.includes(gtin.value))
    gtin.issue = 'Не дублируйте баркод в дополнительном GTIN.';
  const tech = add({
    key: 'techSize',
    label: 'Размер производителя',
    group: 'size',
    hint: 'Для безразмерных товаров оставьте оба размера пустыми.',
  });
  const ru = add({ key: 'wbSize', label: 'Российский размер', group: 'size' });
  if (tech.value || ru.value) {
    tech.required = true;
    ru.required = true;
  }
  return {
    barcode,
    gtin,
    skus,
    size: {
      ...(tech.value && { techSize: tech.value }),
      ...(ru.value && { wbSize: ru.value }),
      ...(skus.length > 0 && { skus }),
    },
  };
}

function selectedPhotos(
  product: SourceProduct,
  edit: ProductEdit,
  warnings: string[],
  issues: string[],
) {
  const requested = edit.photos ?? product.photos;
  const originals = new Set(product.photos);
  const unique = [...new Set(requested)];
  const photos = unique.filter((url) => originals.has(url) && isTransferPhoto(url));
  if (unique.length !== photos.length)
    (edit.photos ? issues : warnings).push(
      'Некоторые фото недоступны для переноса. Выберите прямые ссылки на изображения из Ozon.',
    );
  if (photos.length > 30)
    (edit.photos ? issues : warnings).push(
      'WB принимает до 30 фотографий. В предпросмотре показаны первые 30.',
    );
  if (!photos.length) warnings.push('Нет фото для переноса. Добавьте их в кабинете WB.');
  return photos.slice(0, 30);
}

function separateFields(info: SubjectInfo, warnings: string[], issues: string[]) {
  const docs: WbCharacteristic[] = [];
  const attrs: WbCharacteristic[] = [];
  const named = new Set<string>();
  const usedIds = new Set<number>();
  for (const item of info.fields) {
    if (usedIds.has(item.id)) {
      issues.push('WB вернул повторяющуюся характеристику «' + item.name + '».');
      continue;
    }
    usedIds.add(item.id);
    if (isDocumentField(item)) {
      docs.push(item);
      continue;
    }
    const key = namedKey(item);
    if (item.existNamedField || item.type === 0 || (key && item.existNamedField == null)) {
      if (key && item.required) named.add(key);
      else if (!key && item.required)
        issues.push(
          'Обязательное поле «' +
            item.name +
            '» пока не поддерживается. Проверьте его в кабинете WB.',
        );
      else if (!key) warnings.push('Проверьте поле «' + item.name + '» отдельно в кабинете WB.');
    } else if (item.type === 1 || item.type === 4) attrs.push(item);
    else
      (item.required ? issues : warnings).push(
        'Неизвестный тип характеристики WB «' + item.name + '».',
      );
  }
  return { docs, attrs, named };
}

export function planProduct(
  product: SourceProduct,
  edit: ProductEdit,
  info: SubjectInfo | undefined,
  today: string,
): ProductPlan {
  const issues: string[] = [];
  const warnings = [...product.warnings];
  const fields: PlanField[] = [];
  const add = fieldBuilder(edit, fields);
  if (['barcode', 'vendorCode', 'gtin', 'kizMarked'].some((key) => edit.template[key]?.trim()))
    issues.push(
      'Артикул, баркод, GTIN и подтверждение маркировки задаются только для конкретного товара.',
    );
  const { rubles, ...main } = mainFields(product, add, warnings);
  const shipment = dimensions(product, add, warnings);
  const { skus, barcode, gtin, size } = sizeFields(product, add, warnings);
  const photos = selectedPhotos(product, edit, warnings, issues);
  if (product.archived) warnings.push('Карточка в архиве Ozon. Проверьте актуальность сведений.');
  if (product.groupId)
    warnings.push('На WB будет создана отдельная карточка без объединения вариантов Ozon.');
  const validSubject = info && Number.isSafeInteger(info.subject.id) && info.subject.id > 0;
  if (!validSubject) issues.push('Выберите предмет WB и загрузите его характеристики.');
  else if (edit.subjectId !== undefined && info.subject.id !== edit.subjectId)
    issues.push('Предмет WB изменён. Обновите характеристики.');

  const { docs, attrs, named } = info
    ? separateFields(info, warnings, issues)
    : { docs: [], attrs: [], named: new Set<string>() };
  const { characteristics, unmapped } = info
    ? mapCharacteristics(product, info, attrs, add, warnings)
    : { characteristics: [], unmapped: product.attributes.map((a) => a.name) };
  const attrField = (name: string) => {
    const item = attrs.find((a) => codeField(a.name) === name);
    return item && fields.find((f) => f.key === 'c' + item.id);
  };
  const tnved = attrField('тн вэд');
  const okpd = attrField('окпд 2');
  const codes = outgoingTnved(info, characteristics);
  const marked = codes.some((value) => info?.markedCodes?.some((n) => code(n) === code(value)));
  const kiz = add({
    key: 'kizMarked',
    label: 'Код маркировки нанесён',
    group: 'documents',
    input: 'select',
    choices: ['Да', 'Нет'],
    required: marked,
    hint: 'Сверьте маркировку с ТН ВЭД и GTIN. При изменении артикула или кодов ответ сбросится.',
  });
  if (marked && kiz.value !== 'Да')
    kiz.issue = 'Для этого кода ТН ВЭД подтвердите маркировку товара.';
  else if (kiz.value && !['Да', 'Нет'].includes(kiz.value)) kiz.issue = 'Выберите «Да» или «Нет».';
  if (marked || kiz.value === 'Да') {
    if (!skus.some(validGtin) && !validGtin(gtin.value))
      barcode.issue ??= 'Для маркированного товара требуется действующий GTIN.';
    if (tnved && (tnved.value || !codes.length)) tnved.required = true;
    else if (!tnved && info) kiz.issue ??= 'Для маркированного товара требуется код ТН ВЭД.';
  }
  const documents = planDocuments(edit, docs, add, today, warnings);
  if (documents?.items?.some((item) => item.type === 1 || item.type === 2)) {
    if ((tnved || okpd) && !codes.length && !okpd?.value) {
      const codeField = tnved ?? okpd;
      if (codeField)
        codeField.issue = 'Для проверки документа укажите соответствующий код ТН ВЭД или ОКПД 2.';
    }
    warnings.push('Сверьте код ТН ВЭД или ОКПД 2 с разрешительным документом.');
  }
  const keys = new Set(fields.map((f) => f.key));
  if (
    info &&
    [...Object.keys(edit.manual), ...Object.keys(edit.template)].some(
      (key) => !keys.has(key) && !!(edit.manual[key] ?? edit.template[key])?.trim(),
    )
  )
    issues.push('После смены предмета остались несовместимые значения. Проверьте шаблон и правки.');
  for (const field of fields) {
    if (named.has(field.key)) field.required = true;
    if (field.required && !field.value && field.key !== 'barcode')
      field.issue ??= 'Заполните обязательное поле.';
    if (field.issue) issues.push(field.label + ' — ' + field.issue);
  }
  const upload: WbUpload | null =
    validSubject && !issues.length
      ? {
          subjectID: info.subject.id,
          variants: [
            {
              ...main,
              dimensions: shipment,
              characteristics,
              sizes: [{ ...size, price: rubles }],
              ...(gtin.value && { gtin: gtin.value }),
              ...(kiz.value && { kizMarked: kiz.value === 'Да' }),
              ...(documents && { documents }),
            },
          ],
        }
      : null;
  return {
    fields,
    issues: [...new Set(issues)],
    warnings: [...new Set(warnings)],
    photos,
    upload,
    unmapped,
  };
}
