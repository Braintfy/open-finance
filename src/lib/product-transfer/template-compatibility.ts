// PURPOSE: Allow explicit reuse across WB subjects only when the entire template is supported on the target.
import { blankEdit, type FieldMap, type SubjectInfo, type TransferTemplate } from './model';
import { planProduct } from './planner';
import { noPermits } from './documents';

const emptyProduct = {
  id: '',
  offerId: '',
  name: '',
  brand: '',
  description: '',
  barcodes: [],
  sku: '',
  category: '',
  categoryKey: '',
  photos: [],
  attributes: [],
  price: null,
  currency: 'RUB',
  lengthCm: null,
  widthCm: null,
  heightCm: null,
  weightKg: null,
  archived: false,
  warnings: [],
};

export function templatePlan(values: FieldMap, info: SubjectInfo | undefined, today: string) {
  return planProduct(
    emptyProduct,
    { ...blankEdit(), manual: values, subjectId: info?.subject.id },
    info,
    today,
  );
}

// Human confirmation is still required for applicability of a declaration. A compatible
// field does not establish that the seller's document actually covers a different item.
export function compatibleSubject(
  template: TransferTemplate,
  base: SubjectInfo | undefined,
  target: SubjectInfo | undefined,
  today: string,
) {
  if (!base || !target || base.subject.id !== template.subjectId) return false;
  const values = template.values;
  const keys = Object.keys(values);
  const hasDocs = keys.some((key) => key.startsWith('doc'));
  const plan = templatePlan(values, target, today);
  if (hasDocs && plan.fields.some((f) => f.issue && f.key.startsWith('doc'))) return false;
  return (
    keys.length > 0 &&
    keys.every((key) => {
      if (['vendorCode', 'barcode', 'gtin', 'kizMarked', 'techSize', 'wbSize'].includes(key))
        return false;
      if (key.startsWith('docType') && values[key].trim() === noPermits) return false;
      const applied = plan.fields.find((field) => field.key === key);
      if (!applied || applied.issue) return false;
      if (!/^c\d+$/.test(key)) return true;
      const id = Number(key.slice(1));
      const source = base.fields.find((f) => f.id === id);
      const dest = target.fields.find((f) => f.id === id);
      return (
        !!source &&
        !!dest &&
        source.type === dest.type &&
        source.unit === dest.unit &&
        source.name === dest.name
      );
    })
  );
}
