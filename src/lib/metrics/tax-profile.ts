// PURPOSE: Налоговый профиль слоя метрик — чистые тип, выбор профиля на год и валидация.
// Канон — docs/METRICS_LAYER_DESIGN.md §6: один профиль на календарный год; действует
// профиль с самой ранней valid_from в этом году, иначе унаследованный (последний до
// начала года), иначе null. Без БД и фреймворка; даты — строки 'YYYY-MM-DD'.

import type { LayerTaxMode, TaxProfile } from './tax';

export type TaxIncomeBase = 'buyer_price' | 'with_topups';

export const TAX_MODES: readonly LayerTaxMode[] = ['usn_income', 'usn_income_minus', 'none'];
export const TAX_INCOME_BASES: readonly TaxIncomeBase[] = ['buyer_price', 'with_topups'];

/** Строка biz_tax_profile без служебных полей. Ставки в базисных пунктах (600 = 6 %). */
export interface BizTaxProfile {
  /** 'YYYY-MM-DD' */
  validFrom: string;
  mode: LayerTaxMode;
  rateBp: number;
  minTaxBp: number;
  vatRateBp: number;
  incomeBase: TaxIncomeBase;
  note: string | null;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_BP = 10000;

/** Год из 'YYYY-MM-DD'; NaN, если формат неверен. */
function yearOf(date: string): number {
  const m = DATE_RE.exec(date);
  return m ? Number(m[1]) : Number.NaN;
}

/**
 * Профиль, действующий в календарном году `year`:
 * 1) есть профили с valid_from внутри года → самый ранний из них;
 * 2) иначе → профиль с самой поздней valid_from до начала года (унаследованный);
 * 3) иначе → null. Профили с некорректной датой игнорируются.
 */
export function pickTaxProfileForYear<T extends { validFrom: string }>(
  profiles: readonly T[],
  year: number,
): T | null {
  let inYear: T | null = null;
  let inherited: T | null = null;
  for (const p of profiles) {
    const y = yearOf(p.validFrom);
    if (!Number.isFinite(y)) continue;
    if (y === year) {
      if (inYear === null || p.validFrom < inYear.validFrom) inYear = p;
    } else if (y < year) {
      if (inherited === null || p.validFrom > inherited.validFrom) inherited = p;
    }
  }
  return inYear ?? inherited;
}

/** Параметры для calcPeriodTaxKopecks из профиля. */
export function toTaxProfile(p: Pick<BizTaxProfile, 'mode' | 'rateBp' | 'minTaxBp'>): TaxProfile {
  return { mode: p.mode, rateBp: p.rateBp, minTaxBp: p.minTaxBp };
}

function isBp(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_BP;
}

function isRealDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** Возвращает список ошибок (пустой — профиль годен). Принимает неизвестный ввод. */
export function validateTaxProfile(input: unknown): string[] {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) return ['профиль должен быть объектом'];
  const p = input as Record<string, unknown>;

  if (typeof p.validFrom !== 'string' || !isRealDate(p.validFrom)) {
    errors.push('validFrom: ожидается дата YYYY-MM-DD');
  }
  if (typeof p.mode !== 'string' || !(TAX_MODES as readonly string[]).includes(p.mode)) {
    errors.push('mode: usn_income | usn_income_minus | none');
  }
  if (!isBp(p.rateBp)) errors.push('rateBp: целое 0..10000');
  if (!isBp(p.minTaxBp)) errors.push('minTaxBp: целое 0..10000');
  if (!isBp(p.vatRateBp)) errors.push('vatRateBp: целое 0..10000');
  if (typeof p.incomeBase !== 'string' || !(TAX_INCOME_BASES as readonly string[]).includes(p.incomeBase)) {
    errors.push('incomeBase: buyer_price | with_topups');
  }
  if (p.note !== null && p.note !== undefined && typeof p.note !== 'string') {
    errors.push('note: строка или null');
  }
  return errors;
}
