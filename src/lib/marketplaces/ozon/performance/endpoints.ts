// PURPOSE: Высокоуровневые методы Ozon Performance API.
// См. docs.ozon.ru/api/performance. Все методы используют OzonPerformanceClient.

import { z } from 'zod';
import { isIsoDate } from '@/lib/metrics/period';
import { OzonPerfApiError, OzonPerfDeadlineError, type OzonPerformanceClient } from './client';

// ---------------------------------------------------------------------------
// /api/client/campaign — список кампаний
// ---------------------------------------------------------------------------

const CampaignSchema = z.object({
  id: z.union([z.string(), z.number()]),
  title: z.string().max(300).nullish(),
  state: z.string().max(50).nullish(),
  advObjectType: z.string().max(20).nullish(),
  paymentType: z.string().max(64).nullish(),
  PaymentType: z.string().max(64).nullish(),
  budget: z.union([z.string(), z.number()]).nullish(),
  dailyBudget: z.union([z.string(), z.number()]).nullish(),
  fromDate: z.string().nullish(),
  toDate: z.string().nullish(),
  productCampaignMode: z.string().nullish(),
  placement: z.union([z.string(), z.array(z.string())]).nullish(),
}).passthrough();

const CampaignListSchema = z.object({
  list: z.array(CampaignSchema).max(150_000),
  total: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).optional(),
});

export type PerfCampaign = z.infer<typeof CampaignSchema> & { id: string };

// Ozon uses the long CAMPAIGN_TYPE_INVALID sentinel for referral campaigns.
// Preserve it in raw. The normalized field only accepts a usable payment model.
export function campaignPaymentType(row: Pick<PerfCampaign, 'paymentType' | 'PaymentType'>) {
  return [row.paymentType, row.PaymentType].map((p) => p?.trim())
    .find((p) => p && p.length <= 20 && p !== 'CAMPAIGN_TYPE_INVALID') ?? null;
}

// GET /api/client/campaign uses uint64 millionths of a rouble. Expense reports use roubles.
export function campaignBudgetKopecks(value: string | number | null | undefined) {
  if (value == null || !String(value).trim()) return null;
  const raw = String(value).trim();
  check((typeof value === 'string' || Number.isSafeInteger(value)) && /^\d{1,20}$/.test(raw));
  const micros = BigInt(raw);
  check(micros <= BigInt('18446744073709551615'));
  return Number((micros + BigInt(5000)) / BigInt(10000));
}

/** Missing keys preserve the previous date. A present blank is an explicitly open end. */
export function campaignDate(raw: string | null | undefined) {
  if (raw === undefined) return undefined;
  if (!raw?.trim()) return null;
  const value = raw.trim();
  const day = value.slice(0, 10);
  check(isIsoDate(day) && (value === day || (/^[0-9-]{10}T/.test(value) && Number.isFinite(Date.parse(value)))));
  return day;
}

export async function listCampaigns(client: OzonPerformanceClient): Promise<PerfCampaign[]> {
  const parsed = CampaignListSchema.safeParse(await client.get('/api/client/campaign'));
  check(parsed.success);
  check(parsed.data.total == null || Number(parsed.data.total) === parsed.data.list.length);
  const seen = new Set<string>();
  return parsed.data.list.map((row) => {
    const campaignId = id(row.id);
    check(!seen.has(campaignId));
    seen.add(campaignId);
    const start = campaignDate(row.fromDate);
    const end = campaignDate(row.toDate);
    check(!start || !end || start <= end);
    return { ...row, id: campaignId };
  });
}

// ---------------------------------------------------------------------------
// /api/client/statistic/products/generate (async report по товарам)
// ---------------------------------------------------------------------------

const GenerateReportSchema = z
  .object({
    UUID: z.string().nullish(),
    uuid: z.string().nullish(),
    vendor: z.boolean().nullish(),
  })
  .passthrough()
  .refine((data) => data.UUID == null || data.uuid == null || data.UUID === data.uuid);

const ReportStatusSchema = z
  .object({
    UUID: z.string().nullish(),
    uuid: z.string().nullish(),
    state: z.string().trim().min(1),  // NOT_STARTED | IN_PROGRESS | OK | ERROR
    link: z.string().nullish(),
  })
  .passthrough();

/**
 * Конвертирует YYYY-MM-DD в RFC 3339 (требование Performance API).
 * Для `dateTo` используем конец дня, чтобы захватить весь последний день.
 */
function toRfc3339(yyyymmdd: string, endOfDay = false): string {
  const time = endOfDay ? 'T23:59:59+03:00' : 'T00:00:00+03:00';
  return `${yyyymmdd}${time}`;
}

/**
 * Запускает async-генерацию отчёта статистики по кампаниям с дневной
 * разбивкой (показы/клики/расход/заказы per-SKU per-day per-campaign).
 *
 * Endpoint: **`POST /api/client/statistics`**
 * (operation `SubmitRequest` в docs.ozon.ru/api/performance, строка 1591
 * дампа `Ozon Performance API (2.0).md`).
 *
 * Это **правильный endpoint** для дневной аналитики per-SKU CPC/CPM
 * (Search Promo) кампаний. Старый `/statistic/products/generate` отдаёт
 * **агрегат за период без даты, без views/clicks** — для timeseries не годится.
 *
 * Body schema (REQUIRED поля помечены ★):
 * ```
 * {
 *   campaigns: string[]    // ★ id кампаний (1 → CSV; >1 → ZIP)
 *   from:      RFC3339     // ★ начало периода
 *   to:        RFC3339     // ★ конец периода (max окно 62 дня)
 *   dateFrom:  'YYYY-MM-DD' // опц. (Ozon берёт from/to, dateFrom/dateTo
 *   dateTo:    'YYYY-MM-DD' //       fallback'ы при отсутствии from/to)
 *   groupBy:   'DATE' | 'NO_GROUP_BY' | 'START_OF_WEEK' | 'START_OF_MONTH'
 * }
 * ```
 *
 * **Совет**: всегда передавать ровно одну кампанию → CSV. ZIP с многими
 * кампаниями требует распаковки и усложняет код.
 */
export async function submitStatisticsReport(
  client: OzonPerformanceClient,
  args: {
    campaigns: string[];
    dateFrom: string;
    dateTo: string;
    groupBy?: 'DATE' | 'NO_GROUP_BY' | 'START_OF_WEEK' | 'START_OF_MONTH';
  },
): Promise<string> {
  if (!args.campaigns || args.campaigns.length === 0) {
    throw new Error(
      'Performance API submit-report: `campaigns` обязателен (список id кампаний).',
    );
  }
  const body: Record<string, unknown> = {
    campaigns: args.campaigns,
    from: toRfc3339(args.dateFrom, false),
    to: toRfc3339(args.dateTo, true),
    dateFrom: args.dateFrom,
    dateTo: args.dateTo,
    groupBy: args.groupBy ?? 'DATE',
  };
  const data = (await client.post(
    '/api/client/statistics',
    body,
    GenerateReportSchema, { strict: true, retry: 0 },
  )) as { UUID?: string; uuid?: string } | undefined;
  const id = data?.UUID ?? data?.uuid;
  check(id && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
  return id;
}

/**
 * @deprecated Используй {@link submitStatisticsReport}. Старый endpoint
 * `/statistic/products/generate` (без `s`) возвращает агрегированный отчёт
 * **без даты и без views/clicks** — для дневной timeseries не годится.
 * Оставлено для обратной совместимости и edge cases.
 */
export async function generateSkuStatsReport(
  client: OzonPerformanceClient,
  args: {
    dateFrom: string;
    dateTo: string;
    campaigns: string[];
    groupBy?: 'DATE' | 'NO_GROUP_BY' | 'START_OF_WEEK' | 'START_OF_MONTH';
  },
): Promise<string> {
  return submitStatisticsReport(client, args);
}

/**
 * Запускает async-генерацию CPO отчёта (Оплата за заказ / all_sku_promo).
 * Возвращает UUID.
 *
 * Endpoint: **`GET /api/client/statistics/all_sku_promo/products/generate`**
 * (operation `GenerateAllSkuPromoProductsReport` в дампе).
 *
 * Query params: `timeBounds.from`, `timeBounds.to` (RFC 3339).
 *
 * CSV содержит **per-day агрегат по магазину**, БЕЗ SKU:
 * - дата
 * - статус продвижения (включено/выключено)
 * - расход ₽
 * - продажи из поиска ₽
 * - продажи из рекомендаций ₽
 * - заказы из поиска (шт)
 * - заказы из рекомендаций (шт)
 */
export async function submitCpoDailyReport(
  client: OzonPerformanceClient,
  args: { dateFrom: string; dateTo: string },
): Promise<string> {
  const data = (await client.get(
    '/api/client/statistics/all_sku_promo/products/generate',
    {
      'timeBounds.from': toRfc3339(args.dateFrom, false),
      'timeBounds.to': toRfc3339(args.dateTo, true),
    },
    GenerateReportSchema, { strict: true, retry: 0 },
  )) as { UUID?: string; uuid?: string } | undefined;
  const id = data?.UUID ?? data?.uuid;
  check(id && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
  return id;
}

/** Ozon Performance beta, one eligible CPC campaign per request for a CSV response. */
export async function submitPhrasesReport(
  client: OzonPerformanceClient,
  args: { campaignId: string; dateFrom: string; dateTo: string },
): Promise<string> {
  const { dateFrom, dateTo } = args;
  check(isIsoDate(dateFrom) && isIsoDate(dateTo) && dateFrom >= '2025-02-01' && dateFrom <= dateTo);
  const data = await client.post(
    '/api/client/statistics/phrases',
    { campaigns: [id(args.campaignId)], dateFrom, dateTo, groupBy: 'DATE' },
    GenerateReportSchema, { strict: true, retry: 0 },
  );
  const uuid = data?.UUID ?? data?.uuid;
  check(uuid && /^[a-zA-Z0-9_-]{1,128}$/.test(uuid));
  return uuid;
}

export async function getReportStatus(
  client: OzonPerformanceClient,
  uuid: string,
): Promise<{ state: string; link: string | null }> {
  check(/^[a-zA-Z0-9_-]{1,128}$/.test(uuid));
  const data = (await client.get(
    `/api/client/statistics/${uuid}`,
    undefined,
    ReportStatusSchema, { strict: true },
  )) as { state?: string; link?: string; UUID?: string; uuid?: string } | undefined;
  check(data?.state);
  if (data.UUID != null) check(data.UUID === uuid);
  if (data.uuid != null) check(data.uuid === uuid);
  if (data.state === 'OK') {
    check(data.link);
    reportDownloadPath(data.link, uuid);
  }
  return {
    state: data.state,
    link: data.link ?? null,
  };
}

/** Ozon can still be occupying the account's only export slot. No further submissions this run. */
export class PerformanceReportPendingError extends Error {
  constructor() {
    super('Ozon Performance ещё не подтвердил готовность отчёта. Повторите синхронизацию позже.');
  }
}

/** The exporter explicitly returned ERROR, so its slot is free. */
export class PerformanceReportFailedError extends Error {
  constructor() {
    super('Ozon Performance завершил формирование отчёта с ошибкой.');
  }
}

/** Bound both poll count and wall time. Only scheduled jobs slow down after the first five minutes. */
export async function waitForReport(
  client: OzonPerformanceClient,
  uuid: string,
  opts: { maxAttempts?: number; intervalMs?: number; deadlineAt?: number } = {},
): Promise<string> {
  const maxAttempts = opts.maxAttempts ?? 60;
  const deadline = Math.min(opts.deadlineAt ?? Infinity, client.deadlineAt ?? Infinity);
  for (let i = 0; i < maxAttempts; i += 1) {
    if (Date.now() >= deadline) throw new OzonPerfDeadlineError();
    const { state, link } = await getReportStatus(client, uuid);
    if (Date.now() >= deadline) throw new OzonPerfDeadlineError();
    if (state === 'OK') {
      check(link);
      return link;
    }
    if (state === 'ERROR') throw new PerformanceReportFailedError();
    check(state === 'NOT_STARTED' || state === 'IN_PROGRESS');
    if (i + 1 === maxAttempts) break;
    const intervalMs = opts.intervalMs ?? (Number.isFinite(deadline) && i >= 30 ? 20_000 : 10_000);
    if (Date.now() + intervalMs >= deadline) throw new OzonPerfDeadlineError();
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new PerformanceReportPendingError();
}

/** The CSV often omits campaign ID. Bind its only download key to the polled export. */
function reportDownloadPath(pathOrUrl: string, expectedUuid?: string) {
  const base = 'https://api-performance.ozon.ru';
  check(pathOrUrl.length <= 4096 && !/[\\\r\n]/.test(pathOrUrl));
  let url: URL;
  try { url = new URL(pathOrUrl, base); } catch { throw new PerformanceReportError(); }
  check(url.origin === base && !url.username && !url.password && !url.hash &&
    url.pathname === '/api/client/statistics/report');
  const params = Array.from(url.searchParams);
  check(params.length === 1 && ['UUID', 'uuid'].includes(params[0][0]));
  const key = params[0][1];
  check(/^[a-zA-Z0-9_-]{1,128}$/.test(key) && (expectedUuid === undefined || key === expectedUuid));
  return url.pathname + url.search;
}

export async function downloadReport(
  client: OzonPerformanceClient,
  pathOrUrl: string,
  expectedUuid?: string,
): Promise<string> {
  return client.get<string>(reportDownloadPath(pathOrUrl, expectedUuid), undefined, undefined, { binary: true });
}

// ---------------------------------------------------------------------------
// /api/client/statistics/expense/json — эталонный отчёт расхода по кампаниям.
// ---------------------------------------------------------------------------
//
// Этот endpoint отдаёт **per-day per-campaign** агрегат расхода **по всем
// типам кампаний** (SKU/SEARCH_PROMO/ALL_SKU_PROMO/BANNER/VIDEO_BANNER),
// включая бонусы/абонент-плату. Именно эту цифру видит селлер в Ozon
// рекламном кабинете в разделе «Расход» и именно её мы используем как
// эталон store-total для adsRub.
//
// ВАЖНО (баг v0.18.20): официальный endpoint `/api/client/statistics/expense`
// возвращает **CSV по умолчанию**, JSON — только если в URL добавить `/json`
// (см. doc Ozon Performance API 2.0, раздел GetCampaignExpense). Если звать
// без `/json` — Zod-парсер тихо отдаёт `undefined` и все строки дропаются.
//
// См. docs.ozon.ru/api/performance → Statistics/Expense.

// Preserve existing JSON and CSV variants. Never treat malformed cells as zero.
export class PerformanceReportError extends Error {
  constructor() {
    super('Отчёт Ozon Performance неполный или изменился формат данных.');
  }
}

function check(value: unknown): asserts value {
  if (!value) throw new PerformanceReportError();
}

function requiredNumber(value: unknown, integer = false) {
  check(typeof value === 'number' || typeof value === 'string');
  // A line break inside a quoted number must never turn "1\n2" into 12.
  check(typeof value !== 'string' || !/[\r\n]/.test(value));
  const raw = String(value).trim().replace(/\s/g, '').replace(',', '.');
  const parsed = Number(raw);
  check(/^[+-]?\d+(?:\.\d+)?$/.test(raw) && Number.isSafeInteger(Math.round(parsed * 100)));
  if (integer) check(Number.isInteger(parsed) && parsed >= 0 && parsed <= 2147483647);
  return parsed;
}

function id(value: unknown) {
  check(typeof value === 'string' || Number.isSafeInteger(value));
  const result = String(value ?? '').trim();
  check(/^\d{1,20}$/.test(result) && !/^0+$/.test(result));
  return result;
}

const ExpenseDailyValueSchema = z.object({
  date: z.string().nullish(),
  moneySpent: z.string().or(z.number()).nullish(),
  money_spent: z.string().or(z.number()).nullish(),
}).passthrough();
const ExpenseDailyCampaignSchema = ExpenseDailyValueSchema.extend({
  rows: z.array(ExpenseDailyValueSchema).nullish(),
  values: z.array(ExpenseDailyValueSchema).nullish(),
  daily_results: z.array(ExpenseDailyValueSchema).nullish(),
  dailyResults: z.array(ExpenseDailyValueSchema).nullish(),
});
const ExpenseDailyResponseSchema = z.object({
  list: z.array(ExpenseDailyCampaignSchema).nullish(),
  campaigns: z.array(ExpenseDailyCampaignSchema).nullish(),
  items: z.array(ExpenseDailyCampaignSchema).nullish(),
  rows: z.array(ExpenseDailyCampaignSchema).nullish(),
}).passthrough();

export type ExpenseDailyRow = {
  date: string;
  campaignId: string | null;
  advObjectType: string | null;
  moneySpentRub: number;
  bonusSpentRub: number;
  totalSpentRub: number;
};

type ExpenseObservation = Pick<ExpenseDailyRow, 'date' | 'advObjectType'> & {
  campaignId: string;
  cash: number;
  prepaid: number | null;
  bonus: number | null;
  total: number | null;
};

function expenseRow(
  date: unknown, campaignId: unknown, advType: unknown,
  spent: unknown, prepaid: unknown, bonus: unknown, total?: unknown,
): ExpenseObservation {
  const day = normalizeDate(String(date ?? ''));
  check(day && isIsoDate(day));
  const kop = (v: unknown) => Math.round(requiredNumber(v) * 100);
  const optionalKop = (v: unknown) => v == null || (typeof v === 'string' && !v.trim()) ? null : kop(v);
  check(advType == null || typeof advType === 'string');
  const advObjectType = advType?.trim() || null;
  check(!advObjectType || advObjectType.length <= 20);
  return {
    date: day, campaignId: id(campaignId), advObjectType, cash: kop(spent),
    prepaid: optionalKop(prepaid), bonus: optionalKop(bonus), total: optionalKop(total),
  };
}

function resolveExpense(row: ExpenseObservation, other?: ExpenseObservation): ExpenseDailyRow {
  const matched = (key: 'cash' | 'prepaid' | 'bonus' | 'total') => {
    const a = row[key], b = other?.[key];
    check(a == null || b == null || a === b);
    return a ?? b;
  };
  const prepaid = matched('prepaid');
  const points = matched('bonus');
  const total = matched('total');
  // A missing component cannot be recorded as zero unless a separately supplied total proves the sum.
  check(total != null || (points != null && prepaid != null));
  const paid = matched('cash')! + (prepaid ?? 0);
  const bonus = points ?? 0;
  const sum = paid + bonus;
  check(Number.isSafeInteger(paid) && Number.isSafeInteger(sum) && (total == null || total === sum));
  return {
    date: row.date, campaignId: row.campaignId, advObjectType: row.advObjectType ?? other?.advObjectType ?? null,
    moneySpentRub: paid / 100, bonusSpentRub: bonus / 100, totalSpentRub: sum / 100,
  };
}

function parseExpenseJsonRows(data: unknown) {
  const parsed = ExpenseDailyResponseSchema.safeParse(data);
  check(parsed.success);
  const groups = parsed.data.list ?? parsed.data.campaigns ?? parsed.data.items ?? parsed.data.rows;
  check(groups);
  const rows: ExpenseObservation[] = [];
  for (const group of groups) {
    const details = group.rows ?? group.values ?? group.daily_results ?? group.dailyResults ?? [group];
    for (const r of details) {
      const prepaid = r.prepaymentSpent ?? r.prepayment_spent ?? r.prepaidMoneySpent ?? r.prepaid_money_spent
        ?? r.moneySpentAccount ?? r.money_spent_account ?? r.accountSpent ?? r.account_spent
        ?? r.prepaidSpent ?? r.prepaid_spent;
      rows.push(expenseRow(
        r.date, group.campaignId ?? group.campaign_id ?? group.id, group.advObjectType ?? group.adv_object_type,
        r.moneySpent ?? r.money_spent, prepaid, r.bonusSpent ?? r.bonus_spent,
        r.total ?? r.totalSpent ?? r.total_spent,
      ));
    }
  }
  return rows;
}

function parseExpenseCsv(text: string) {
  return parseCsv(text, true).map((row) => {
    const get = values(row);
    return expenseRow(
      get('Дата', 'date'), get('ID', 'ID кампании', 'Идентификатор кампании', 'campaignId', 'campaign', 'Кампания'), null,
      get('Расход', 'Расход, ₽', 'Расход ₽', 'money_spent', 'moneySpent'),
      get('Расход с абонентского счёта', 'Расход с абонентского счета', 'prepaymentSpent', 'prepayment_spent'),
      get('Расход бонусов', 'bonus_spent', 'bonusSpent'),
      get('Всего', 'total', 'totalSpent', 'total_spent'),
    );
  });
}

export function sumExpenseRows(rows: ExpenseDailyRow[]): number {
  return rows.reduce((s, r) => s + Math.round(r.totalSpentRub * 100), 0) / 100;
}

type ExpenseScope = { dateFrom: string; dateTo: string; campaignIds?: string[] };

function checkedExpense(rows: ExpenseObservation[], args: ExpenseScope) {
  const result = new Map<string, ExpenseObservation>();
  const ids = args.campaignIds?.length ? new Set(args.campaignIds) : undefined;
  for (const row of rows) {
    const key = row.date + ':' + row.campaignId;
    check(!result.has(key) && row.date >= args.dateFrom && row.date <= args.dateTo);
    check(!ids || ids.has(row.campaignId));
    result.set(key, row);
  }
  return result;
}

export function isPerfAccessError(error: unknown) {
  return error instanceof OzonPerfDeadlineError || (error instanceof OzonPerfApiError && [401, 403, 429].includes(error.status));
}

/** Corroborate amounts per campaign and day. An absent component may be supplied by the other format. */
export async function getExpenseDaily(client: OzonPerformanceClient, args: ExpenseScope): Promise<ExpenseDailyRow[]> {
  check(isIsoDate(args.dateFrom) && isIsoDate(args.dateTo) && args.dateFrom <= args.dateTo);
  const params: Record<string, string> = { dateFrom: args.dateFrom, dateTo: args.dateTo };
  if (args.campaignIds?.length) params.campaignIds = args.campaignIds.map(id).join(',');
  let jsonRows: ExpenseObservation[] = [];
  let csvRows: ExpenseObservation[] = [];
  let failure: unknown;
  try {
    jsonRows = parseExpenseJsonRows(await client.get('/api/client/statistics/expense/json', params));
  } catch (error) {
    if (isPerfAccessError(error)) throw error;
    failure = error;
  }
  const json = checkedExpense(jsonRows, args);
  try {
    csvRows = parseExpenseCsv(await client.get<string>('/api/client/statistics/expense', params, undefined, { binary: true }));
  } catch (error) {
    if (isPerfAccessError(error)) throw error;
    if (!(failure instanceof OzonPerfApiError)) failure = error;
  }
  const csv = checkedExpense(csvRows, args);
  if (!json.size && !csv.size && failure) throw failure;
  // Prefer a true superset. Different omissions could signal a truncated or changing pending report.
  const [full, extra] = json.size >= csv.size ? [json, csv] : [csv, json];
  for (const key of extra.keys()) check(full.has(key));
  return Array.from(full, ([key, row]) => resolveExpense(row, extra.get(key)));
}

// parseCsvLine используется ниже (определён в основном CSV-блоке).

// ---------------------------------------------------------------------------
// /api/client/cluster/list — УДАЛЕНО (v0.18.22).
// ---------------------------------------------------------------------------
//
// Раньше тут жил `getClusterList` для Performance API, но эндпойнт
// `cluster/list` есть ТОЛЬКО в Seller API. Performance возвращает 404.
// Сейчас справочник кластеров читается через
// `getClusterListSeller` из `../endpoints.ts` (POST /v1/cluster/list).

// ---------------------------------------------------------------------------
// /api/client/statistics/campaign/media — медиа-статистика по кампаниям
// ---------------------------------------------------------------------------

const MediaStatsSchema = z
  .object({
    list: z.array(z.record(z.unknown())).optional(),
  })
  .passthrough();

export async function getMediaStatistics(
  client: OzonPerformanceClient,
  args: { dateFrom: string; dateTo: string; campaignId?: string },
): Promise<Array<Record<string, unknown>>> {
  const data = (await client.get(
    '/api/client/statistics/campaign/media',
    {
      dateFrom: args.dateFrom,
      dateTo: args.dateTo,
      campaignId: args.campaignId,
    },
    MediaStatsSchema,
  )) as { list?: Array<Record<string, unknown>> } | undefined;
  return data?.list ?? [];
}

// ---------------------------------------------------------------------------
// CSV-парсинг отчётов Performance API.
// Формат:   "колонка1";"колонка2";...
//           "v1";"v2";...
// ---------------------------------------------------------------------------

/**
 * Распарсить CSV в массив записей. Учитывает кавычки и `;`-разделитель.
 * Pure-function, тестируется отдельно.
 */
/**
 * Сигнатуры реальных колонок Ozon Performance CSV. parseCsv ищет первую
 * строку файла, в которой ХОТЯ БЫ ОДНА ячейка совпадает с этими алиасами.
 * Это нужно потому, что Ozon CSV ВСЕГДА начинается с метастрок:
 *   "Кампания 123 (CPC)";"01.05.2026-31.05.2026"
 *   ""
 *   sku;"Название товара";"Цена товара, ₽";Показы;Клики;"CTR (%)";...
 * Брать line[0] как header — баг, который тихо съедал ВСЕ строки sync'а.
 */
const CSV_HEADER_SIGNALS = [
  'sku',
  'артикул',
  'id товара',
  'product id',
  'дата',
  'date',
  'день',
  'расход',
  'expense',
  'spent',
  'показы',
  'клики',
];

/**
 * Возвращает индекс первой строки CSV, которая выглядит как заголовок:
 * содержит хотя бы одну ячейку из CSV_HEADER_SIGNALS. Если ни одна
 * строка не подходит — возвращает 0 (fallback на старое поведение).
 */
export function detectHeaderIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i]).map((c) => c.trim().toLowerCase());
    if (cells.some((c) => CSV_HEADER_SIGNALS.includes(c))) return i;
  }
  return 0;
}

/** Preserve embedded CR/LF verbatim. An escaped pair of quotes leaves the quote state unchanged. */
function csvRecords(text: string, strict: boolean) {
  const records: string[] = [];
  let start = text.startsWith('\uFEFF') ? 1 : 0;
  let quoted = false;
  for (let i = start; i <= text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    if (i < text.length && (quoted || (ch !== '\n' && ch !== '\r'))) continue;
    if (i > start) {
      if (strict) check(records.length < 150_000);
      records.push(text.slice(start, i));
    }
    start = i + 1;
  }
  if (strict) check(!quoted && records.length > 0);
  return records;
}

export function parseCsv(text: string, strict = false): Array<Record<string, string>> {
  if (strict) check(typeof text === 'string' && text.length > 0 && text.length <= 32 * 1024 * 1024 && !text.includes('\0'));
  const lines = csvRecords(text, strict);
  if (lines.length === 0) return [];
  const headerIdx = detectHeaderIndex(lines);
  const header = parseCsvLine(lines[headerIdx], strict).map((h) => h.trim());
  if (strict) {
    const columns = header.filter(Boolean).map((h) => h.toLowerCase());
    check(!columns.some((c) => ['constructor', '__proto__', 'prototype'].includes(c)));
    check(new Set(columns).size === columns.length && columns.length >= 2 && columns.length <= 128);
    check(columns.some((c) => /^(дата|день|date)(?:$|[ ,(])/.test(c)));
  }
  const dateIndex = header.findIndex((h) => /^(дата|день|date)$/i.test(h));
  const rows: Array<Record<string, string>> = [];
  let seenFooter = false;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i], strict);
    if (!cells.some((c) => c.trim())) continue;
    if (strict) {
      // Ozon may put «Всего» under «День» after an empty SKU, or in the first cell.
      check(!seenFooter);
      if ([cells[0], cells[dateIndex]].some((cell) => /^(итого|всего|total)[: ]*$/i.test(cell?.trim() ?? ''))) {
        seenFooter = true;
        continue;
      }
      check(cells.length === header.length);
    }
    const row: Record<string, string> = Object.create(null);
    for (let j = 0; j < header.length; j += 1) {
      row[header[j]] = cells[j] ?? '';
    }
    rows.push(row);
  }
  return rows;
}

function parseCsvLine(line: string, strict = false): string[] {
  const out: string[] = [];
  let i = 0;
  let cur = '';
  let inQuote = false;
  while (i < line.length) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        if (strict) check(i + 1 === line.length || line[i + 1] === ';');
        inQuote = false;
        i += 1;
        continue;
      }
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (strict) check(cur.length === 0);
      inQuote = true;
      i += 1;
      continue;
    }
    if (ch === ';') {
      if (strict) check(out.length < 127);
      out.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  if (strict) check(!inQuote);
  out.push(cur);
  return out;
}

/**
 * Нормализует дату Ozon в ISO `YYYY-MM-DD`. Поддерживает оба формата,
 * которые встречаются в CSV-отчётах Performance API:
 *  - ISO `2026-05-19` (включая `2026-05-19T...`)
 *  - RU `19.05.2026`
 * Возвращает null если строка не похожа ни на один.
 */
export function normalizeDate(value: string | undefined | null): string | null {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}(?:$|[ T]\d{2}:)/.test(raw)) return raw.slice(0, 10);
  const ru = raw.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:$|[ T]\d{2}:)/);
  if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}`;
  return null;
}

/**
 * Парсит число в формате RU («1 234,56» → 1234.56). Безопасно для пустых
 * и нечисловых значений (возвращает 0).
 */
export function parseRuNumber(value: string | undefined | null): number {
  if (!value) return 0;
  const trimmed = String(value).trim().replace(/\s/g, '').replace(',', '.');
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Проверка что заголовок CSV действительно SKU-stats отчёт (а не «Оплата за
 * заказ» или другой формат). Должна найтись хотя бы одна из колонок SKU.
 */
export function isSkuStatsHeader(row: Record<string, string>): boolean {
  const aliases = [
    'sku',
    'sku товара',
    'sku product',
    'артикул',
    'артикул товара',
    'id товара',
    'product id',
  ];
  for (const k of Object.keys(row)) {
    if (aliases.includes(k.trim().toLowerCase())) return true;
  }
  return false;
}

/** Use exact aliases first. A unit suffix must not select a neighbouring metric or model sales. */
function values(row: Record<string, string>) {
  const fields = new Map(Object.entries(row).map(([key, value]) => [key.trim().toLowerCase(), value]));
  return (...aliases: string[]) => {
    for (const alias of aliases) {
      const value = fields.get(alias.toLowerCase());
      if (value !== undefined) return value;
    }
    for (const alias of aliases) {
      for (const [key, value] of fields) {
        if (!key.startsWith(alias.toLowerCase()) || key.includes('модел')) continue;
        const suffix = key.slice(alias.length);
        if (/^\s*[,₽(]|^\s+(?:шт|руб|с ндс)/i.test(suffix)) return value;
      }
    }
    return undefined;
  };
}

function amount(value: string | undefined, strict: boolean, integer = false) {
  if (strict) return requiredNumber(value, integer);
  const number = parseRuNumber(value);
  return integer ? Math.round(number) : number;
}

type Field = ReturnType<typeof values>;

function statsDate(get: Field) {
  return normalizeDate(get('День', 'Дата отчёта', 'Дата отчета', 'Дата статистики', 'date', 'Дата'));
}

function campaign(get: Field, strict: boolean) {
  const explicit = get('campaignId', 'campaign_id', 'Идентификатор кампании', 'ID кампании');
  if (strict && explicit !== undefined) return id(explicit);
  const value = (explicit ?? get('Кампания'))?.trim();
  return value && /^\d+$/.test(value) ? value : null;
}

function spend(get: Field, strict: boolean) {
  return amount(get('moneySpent', 'Расход', 'Затраты', 'Расход в рублях', 'Расход, ₽', 'expense', 'spent'), strict);
}

/** The beta report publishes impressions and clicks only, by query, product and day. */
export function parsePhraseRow(row: Record<string, string>) {
  const get = values(row);
  // Only normalize pasted separators after parsing the complete quoted CSV field.
  const query = get('Поисковый запрос')?.replace(/\r\n|[\r\n\t]/g, ' ');
  check(query && !/[\u0000-\u001f\u007f]/.test(query));
  const phrase = query.trim();
  check(phrase && phrase.length <= 500);
  return {
    date: statsDate(get),
    campaignId: campaign(get, true),
    sku: id(get('sku')),
    phrase,
    views: requiredNumber(get('Показы'), true),
    clicks: requiredNumber(get('Клики'), true),
  };
}

/** Strict mode is required before writing. Optional mode keeps the preview/diagnostic API. */
export function parseSkuStatsRow(row: Record<string, string>, strict = false) {
  const get = values(row);
  const sku = (get('sku', 'SKU товара', 'SKU product', 'ID товара', 'Product ID', 'Артикул', 'Артикул товара') ?? '').trim();
  // The same CSV can contain both order counts and order values with the same prefix.
  const units = Object.entries(row).find(([key]) =>
    /^(orders|заказы(?: в штуках|,? шт\.?| \(шт\.?\))?|продано товаров(?:,? шт\.?)?|количество заказов)$/i.test(key.trim()),
  )?.[1];
  return {
    sku: strict ? id(sku) : /^\d+$/.test(sku) ? sku : '',
    campaignId: campaign(get, strict),
    date: statsDate(get),
    views: amount(get('views', 'Показы'), strict, true),
    clicks: amount(get('clicks', 'Клики'), strict, true),
    cartAdds: amount(get('cartAdds', 'В корзину', 'Добавления в корзину', 'Количество добавлений товара в корзину'), strict, true),
    orders: amount(units, strict, true),
    ordersRub: amount(get(
      'Продажи в продвижении, ₽', 'Продажи в продвижении ₽', 'Продажи в продвижении',
      'Продажи, ₽', 'Продажи ₽', 'Выручка', 'ordersMoney',
      'Заказано на сумму, ₽', 'Заказано на сумму ₽', 'Заказано на сумму',
      'Заказы (руб.)', 'Заказы в рублях', 'Заказы, ₽', 'Сумма заказов',
    ), strict),
    expenseRub: spend(get, strict),
  };
}

// ---------------------------------------------------------------------------
// CPO daily CSV (all_sku_promo) — агрегат по магазину per-day без SKU.
// Колонки (по дампу docs.ozon.ru/api/performance):
//   - дата
//   - статус продвижения
//   - расход, ₽
//   - продажи из поиска, ₽
//   - продажи из рекомендаций, ₽
//   - заказы из поиска (шт)
//   - заказы из рекомендаций (шт)
// ---------------------------------------------------------------------------

/** Эвристика: содержит ли CSV CPO-отчёт (есть колонка «расход» и нет SKU). */
export function isCpoDailyHeader(row: Record<string, string>): boolean {
  const keys = Object.keys(row).map((k) => k.trim().toLowerCase());
  const hasDate = keys.some((k) => k === 'date' || k === 'дата' || k === 'день');
  const hasExpense = keys.some(
    (k) => k.includes('расход') || k === 'expense' || k === 'spent',
  );
  const hasSku = keys.some((k) => k === 'sku' || k === 'артикул' || k === 'product id');
  return hasDate && hasExpense && !hasSku;
}

export function parseCpoDailyRow(row: Record<string, string>, strict = false) {
  const get = values(row);
  const date = statsDate(get);
  if (!date) return null;
  const status = (get('Статус', 'Статус продвижения', 'Продвижение', 'status') ?? '').trim();
  if (strict) check(status.length > 0 && status.length <= 50);
  return {
    date,
    expenseRub: spend(get, strict),
    salesSearchRub: amount(get('Продажи из поиска', 'sales_search'), strict),
    salesRecoRub: amount(get('Продажи из рекомендаций', 'sales_reco'), strict),
    ordersSearch: amount(get('Заказы из поиска', 'orders_search'), strict, true),
    ordersReco: amount(get('Заказы из рекомендаций', 'orders_reco'), strict, true),
    status,
  };
}
