// PURPOSE: Совместить дневной расход кабинета и отчёты CPC/CPO без двойного счёта.
// Все суммы до выдачи в API — целые копейки. Нет зависимостей от БД или API.

type Campaign = { campaignId: string | null; advObjectType: string | null };

function normalizeType(value: string | null): string | null {
  return value?.trim().toUpperCase() || null;
}

/** Вызывать для справочника одного tenant и аккаунта. ID — строки с ведущими нулями. */
export function expenseTypeResolver(campaigns: readonly Campaign[]) {
  const types = new Map<string, string | null>();
  for (const campaign of campaigns) {
    const id = campaign.campaignId?.trim();
    if (!id || id.startsWith('__store__:')) continue;
    // При неоднозначном совпадении не угадываем тип по первой строке.
    types.set(id, types.has(id) ? null : normalizeType(campaign.advObjectType));
  }
  return (row: Campaign): string | null =>
    normalizeType(row.advObjectType) ?? types.get(row.campaignId?.trim() ?? '') ?? null;
}

export type ExpensePart = { advObjectType: string | null; kopecks: number };

/** Отчёт ALL_SKU пересекается с expense. Выбираем один источник для аккаунта за день.
 * Явный ноль достовернее старого отчёта. Неизвестный платный тип может скрывать CPO. */
export function resolveCpoDay(parts: readonly ExpensePart[], reportKopecks?: number) {
  let cpo: number | undefined;
  let unresolved = false;
  for (const part of parts) {
    const type = normalizeType(part.advObjectType);
    if (type === 'ALL_SKU_PROMO' || type === 'SEARCH_PROMO') {
      cpo = (cpo ?? 0) + part.kopecks;
    } else if (!type && part.kopecks !== 0) {
      unresolved = true;
    }
  }
  if (reportKopecks !== undefined && (cpo === undefined || unresolved)) {
    return { source: 'all_sku_report', kopecks: reportKopecks } as const;
  }
  return cpo === undefined ? null : { source: 'expense', kopecks: cpo } as const;
}

/** Суммы bigint от postgres.js приходят строками. Каждый ряд уже сгруппирован по типу. */
export type PerfSpendRow = {
  accountId: string;
  date: string;
  source: 'expense' | 'cpc' | 'cpo';
  advObjectType: string | null;
  kopecks: number | string;
  money: number | string;
  bonus: number | string;
  correction?: number | string;
};

/** Для неполных окон сверяем отчёты отдельно по каждому аккаунту и дню.
 * Расход кабинета уже включает CPO, CPC и бонусы. Отчёты его только детализируют. */
export function summarizePerformance(rows: readonly PerfSpendRow[]) {
  type Day = { date: string; correction: number; parts: ExpensePart[]; cpc?: number; cpo?: number };
  const days = new Map<string, Day>();
  const byType = new Map<string | null, number>();
  let expense = 0;
  let money = 0;
  let bonus = 0;
  for (const row of rows) {
    const key = `${row.accountId}:${row.date}`;
    const day: Day = days.get(key) ?? { date: row.date, parts: [], correction: 0 };
    const kopecks = Number(row.kopecks);
    if (row.source === 'expense') {
      const type = normalizeType(row.advObjectType);
      day.parts.push({ advObjectType: type, kopecks });
      byType.set(type, (byType.get(type) ?? 0) + kopecks);
      expense += kopecks;
      day.correction += Number(row.correction ?? 0);
      money += Number(row.money);
      bonus += Number(row.bonus);
    } else if (row.source === 'cpc') {
      day.cpc = (day.cpc ?? 0) + kopecks;
    } else {
      day.cpo = kopecks;
    }
    days.set(key, day);
  }

  let cpc = 0;
  let cpo = 0;
  let total = 0;
  let comparableCpc = 0;
  let comparableCpo = 0;
  const missingCpc = new Set<string>();
  const discrepantDates = new Set<string>();
  let absoluteSplitGap = 0;
  let absoluteResidual = 0;
  const byDate = new Map<string, number>();
  for (const day of days.values()) {
    const resolved = resolveCpoDay(day.parts, day.cpo)?.kopecks ?? 0;
    const clicks = day.cpc ?? 0;
    cpc += clicks;
    cpo += resolved;
    const report = clicks + resolved;
    const spent = day.parts.length ? day.parts.reduce((s, p) => s + p.kopecks, 0) : report;
    if (day.parts.length) {
      if (day.cpc === undefined && day.parts.some((p) => p.advObjectType === 'SKU' && p.kopecks > 0)) {
        missingCpc.add(day.date);
      }
      // Never let overstatement in one shop or on another day offset a shortfall.
      if (report !== spent) discrepantDates.add(day.date);
      absoluteSplitGap += Math.abs(report - spent);
      absoluteResidual += Math.abs(report - spent + day.correction);
      comparableCpc += clicks;
      comparableCpo += resolved;
    }
    total += spent;
    byDate.set(day.date, (byDate.get(day.date) ?? 0) + spent);
  }
  const comparable = comparableCpc + comparableCpo;
  return {
    total,
    comparableCpc,
    missingCpcDays: missingCpc.size,
    comparableCpo,
    splitGap: byType.size ? comparable - expense : null,
    absoluteResidual: byType.size ? absoluteResidual : null,
    absoluteSplitGap: byType.size ? absoluteSplitGap : null,
    splitGapDays: discrepantDates.size,
    hasExpense: byType.size > 0,
    expense,
    money,
    bonus,
    cpc,
    cpo,
    reconciliationGapPct:
      expense > 0 && !missingCpc.size ? (absoluteSplitGap / expense) * 100 : null,
    byDate: [...byDate].sort(([a], [b]) => a.localeCompare(b)),
    byType: [...byType].sort(([, a], [, b]) => b - a),
  };
}
