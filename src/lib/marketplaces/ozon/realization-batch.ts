// PURPOSE: One accounting fact per summary line. Posting detail is stored once as evidence, never added twice.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { NewOzonRealizationRow } from '@/lib/db/schema/marketplaces';
import { addDays, addMonths, isIsoDate, monthOf, mskDayOf } from '@/lib/metrics/period';
import { compareDocumentBalance, sumMoney, type FinanceBalance } from './finance-balance';
import { checkRealizationPair, documentTotals, FinanceReportError, MAX_REPORT_ROWS, type ReportLine } from './realization-csv';
import { CachedReportMismatch, type ReportDocument, type ReportPair } from './realization-reports';
import { mapRealizationRow } from './realization-map';

type Scope = { tenantId: string; accountId: string };
export const REPORT_SOURCE = 'ozon-number-v1';
export const RECHECK_MS = 7 * 24 * 60 * 60_000;

// Match parseFinanceBalance's field order. PostgreSQL JSONB reorders object keys.
// Rebuilding the shape gives sourceKey the same input before and after a round trip.
const integer = z.number().int().safe();
const side = z.object({ paid: integer, partners: integer, bonus: integer, fee: integer, net: integer });
const totals = side.extend({ units: integer });
const storedBalance = z.object({
  opening: integer, closing: integer, accrued: integer, payments: z.array(integer),
  sales: side, returns: side,
  services: z.array(z.object({ name: z.string().min(1).max(160), amount: integer })).max(2000),
});
const day = z.string().refine(isIsoDate);
const header = z.object({
  number: z.string().min(1).max(128), start_date: day, stop_date: day,
  currency_sys_name: z.literal('RUB'), source: z.literal(REPORT_SOURCE),
  version: z.string().min(1), postingVersion: z.string().min(1),
});
const storedReport = z.object({
  checkedAt: integer.positive(), refreshFailed: z.boolean().optional(),
  source: z.literal(REPORT_SOURCE), key: z.string(), batch: z.string(),
  from: day, to: day, documents: integer.positive().max(12), summaryCount: integer.positive(),
  postingCount: integer.positive(), totals: z.object({ sales: totals, returns: totals }),
  balance: storedBalance.nullable(),
});

function fingerprint(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function sourceKey(docs: ReportDocument[], balance: FinanceBalance | null) {
  return fingerprint([REPORT_SOURCE, docs.map((d) => [d.number, d.from, d.to]), balance && storedBalance.parse(balance)]);
}

export function prepareRealizationBatch(ctx: Scope, docs: ReportPair[], balance: FinanceBalance | null) {
  if (!docs.length) throw new FinanceReportError('Нет новых документов.');
  const from = monthOf(docs[0].from);
  const to = docs.reduce((end, d) => d.to > end ? d.to : end, from);
  const periodFrom = new Date(`${from}T00:00:00Z`);
  const periodTo = new Date(`${addDays(to, 1)}T00:00:00Z`);
  const summary = docs.flatMap((d) => d.summary);
  const totals = documentTotals(summary);
  const gaps = balance && compareDocumentBalance(totals, balance);
  if (gaps?.length) {
    const Mismatch = docs.some((doc) => doc.reused) ? CachedReportMismatch : FinanceReportError;
    throw new Mismatch('Документы не сходятся с балансом Ozon по оплатам, возвратам или вознаграждению.');
  }
  const rows: NewOzonRealizationRow[] = [];
  const report = {
    checkedAt: Date.now(), source: REPORT_SOURCE, key: sourceKey(docs, balance),
    batch: fingerprint(docs.map((doc) => [doc.number, doc.version, doc.postingVersion])),
    from, to, documents: docs.length, summaryCount: summary.length,
    postingCount: docs.reduce((n, d) => n + d.posting.length, 0), totals, balance,
  };
  const movementDoc = new Map<string, string>();
  for (const doc of docs) {
    if (!doc.summary.length || !doc.posting.length || monthOf(doc.to) !== from || monthOf(doc.from) !== from) {
      throw new FinanceReportError('Нет полных данных за один расчётный месяц.');
    }
    const header = {
      number: doc.number, start_date: doc.from, stop_date: doc.to, currency_sys_name: 'RUB',
      source: REPORT_SOURCE, version: doc.version, postingVersion: doc.postingVersion,
    };
    // Associate by (document, SKU), not row number. A summary row may combine multiple
    // shipments and returns. Spread attachments over the SKU's rows to limit JSON size.
    const slots = new Map<string, number[]>();
    const slices: ReportLine[][] = doc.summary.map(() => []);
    doc.summary.forEach((r, i) => {
      const sku = String(r.item.sku);
      if (!slots.has(sku)) slots.set(sku, []);
      slots.get(sku)!.push(i);
    });
    const cursor = new Map<string, number>();
    for (const p of doc.posting) {
      const sku = String(p.item.sku);
      for (const side of ['delivery_commission', 'return_commission'] as const) {
        if (!p[side]?.quantity) continue;
        const key = JSON.stringify([p.postingNumber, sku, side]);
        const owner = movementDoc.get(key);
        if (owner && owner !== doc.number) throw new FinanceReportError('Отправление повторяется в разных документах.');
        movementDoc.set(key, doc.number);
      }
      const indexes = slots.get(sku);
      if (!indexes?.length) throw new FinanceReportError('Не найден товар позаказной строки.');
      const at = cursor.get(sku) ?? 0;
      slices[indexes[at % indexes.length]].push(p);
      cursor.set(sku, at + 1);
    }
    for (const [i, line] of doc.summary.entries()) {
      const plan = mapRealizationRow(line);
      if (plan.residualRub >= 0.005) throw new FinanceReportError('Не все выплаты Ozon объяснены.');
      const rowNo = rows.length + 1;
      rows.push({
        tenantId: ctx.tenantId, accountId: ctx.accountId, periodFrom, periodTo, rowNo,
        sku: plan.sku, offerId: plan.offerId, qty: plan.qty,
        grossKopecks: plan.grossKopecks, commissionKopecks: plan.commissionKopecks,
        logisticsKopecks: 0, adsKopecks: 0,
        raw: { ...line, header, postingsBySku: slices[i], ...(rowNo === 1 ? { report } : {}) },
      });
    }
  }
  return { rows, report, periodFrom, periodTo };
}

/** A single month, projected in SQL without sending whole exports back to Node. */
export type RealizationEvidence = {
  count: number;
  postingCount: number;
  reports: number;
  units: number | string;
  gross: number | string;
  commission: number | string;
  summaryValid: boolean;
  postingsValid: boolean;
  verified: boolean;
  last: string | null;
  revision: string | null;
  report: unknown;
  headers: unknown;
};

function matchesDocuments(from: string, report: z.infer<typeof storedReport>, evidence: RealizationEvidence) {
  if (report.from !== from || monthOf(from) !== from || monthOf(report.to) !== from ||
      report.to !== evidence.last || report.summaryCount !== evidence.count || report.postingCount !== evidence.postingCount ||
      report.summaryCount + report.postingCount > MAX_REPORT_ROWS * 2 || (!!report.balance !== evidence.verified)) return false;
  const parsed = z.array(header).length(report.documents).safeParse(evidence.headers);
  if (!parsed.success) return false;
  const docs = parsed.data.sort((a, b) => a.start_date.localeCompare(b.start_date));
  const numbers = new Set<string>();
  let next = from;
  for (const doc of docs) {
    if (numbers.has(doc.number) || doc.start_date !== next || doc.stop_date < next) return false;
    numbers.add(doc.number);
    next = addDays(doc.stop_date, 1);
  }
  if (next !== addDays(report.to, 1) ||
      report.batch !== fingerprint(docs.map((d) => [d.number, d.version, d.postingVersion])) ||
      report.key !== sourceKey(docs.map((d) => ({ number: d.number, from: d.start_date, to: d.stop_date })), report.balance)) {
    return false;
  }
  const b = report.balance;
  const { sales, returns } = report.totals;
  try {
    const commission = -sumMoney([sales.fee, returns.fee]);
    if (Number(evidence.units) !== sumMoney([sales.units, returns.units]) ||
        Number(evidence.commission) !== commission ||
        Number(evidence.gross) !== sumMoney([sales.net, returns.net, commission])) return false;
    return !b || (!compareDocumentBalance(report.totals, b).length &&
      sumMoney([b.sales.net, b.returns.net, ...b.services.map((s) => s.amount)]) === b.accrued &&
      sumMoney([b.opening, b.accrued, ...b.payments]) === b.closing);
  } catch {
    return false;
  }
}

export function inspectRealization(from: string, evidence: RealizationEvidence) {
  const { count, verified, last, revision } = evidence;
  const parsed = storedReport.safeParse(evidence.report);
  const report = parsed.success ? parsed.data : null;
  const checkedAt = report && report.checkedAt <= Date.now() ? report.checkedAt : null;
  const intact = !!(report && checkedAt && evidence.reports === 1 && evidence.summaryValid && evidence.postingsValid &&
    matchesDocuments(from, report, evidence));
  // A failed refresh changes freshness, never the integrity or time of the last successful report.
  const refreshFailed = report?.refreshFailed === true;
  const key = report?.key ?? null;
  const batch = report?.batch ?? null;
  // checkedAt changes even on an unchanged export. revision also catches two writes in the same millisecond.
  const stamp = count ? fingerprint([revision, key, batch, checkedAt, refreshFailed, count, evidence.postingCount, last, verified, intact]) : null;
  return { count, stamp, checkedAt, refreshFailed, last, key, batch, expected: report?.summaryCount ?? null, verified, intact, report };
}

type Snapshot = ReturnType<typeof inspectRealization>;

/** null = keep this fresh snapshot. Otherwise require exports created since this time. */
export function realizationRefreshSince(
  docs: ReportDocument[], balance: FinanceBalance | null, saved: Snapshot, force = false, now = Date.now(),
) {
  const same = saved.intact && saved.key === sourceKey(docs, balance);
  // An unavailable balance only permits an initial single pair or a retry of that
  // same pair. A failed check invalidates freshness, not the document identity.
  if (!balance && (docs.length !== 1 || docs[0].from !== monthOf(docs[0].from) ||
      (saved.count > 0 && (!same || saved.verified)))) {
    throw new FinanceReportError('Для сверки этого набора документов нужен доступ к балансу Ozon.');
  }
  if (force) return now;
  const previous = saved.checkedAt ?? 0;
  if (same && !saved.refreshFailed && previous > 0 && previous <= now && now - previous < RECHECK_MS) return null;
  return previous;
}

/** Called under the month lock with a validated batch. Replays still need a row-by-row comparison. */
export function planRealizationWrite(
  current: Snapshot, report: ReturnType<typeof prepareRealizationBatch>['report'], expectedStamp: string | null,
) {
  const same = current.intact && current.key === report.key;
  const downgrade = current.count > 0 && !report.balance && (!same || current.verified ||
    report.summaryCount < current.count || report.postingCount < (current.report?.postingCount ?? 0));
  if (current.stamp !== expectedStamp || downgrade || (current.last && current.last > report.to) ||
      (current.intact && current.checkedAt !== null && current.checkedAt > report.checkedAt)) {
    throw new FinanceReportError('В базе уже есть более полная или новая версия. Прежняя версия сохранена.');
  }
  return same && current.batch === report.batch && current.count === report.summaryCount &&
    current.report?.postingCount === report.postingCount ? 'replay' : 'replace';
}

export function isRealizationStale(
  from: string, saved: Pick<Snapshot, 'count' | 'intact' | 'checkedAt' | 'refreshFailed'>, now = Date.now(),
) {
  if (!saved.count) return false;
  if (saved.refreshFailed || !saved.intact || !saved.checkedAt || saved.checkedAt > now) return true;
  // Only the current month and two preceding months are in the automatic weekly refresh window.
  const current = monthOf(mskDayOf(new Date(now)));
  return from >= addMonths(current, -2) && from <= current && now - saved.checkedAt >= RECHECK_MS;
}

/** Recheck the exact rows bound for INSERT before the monthly DELETE can run. */
export function assertRealizationBatch(ctx: Scope, data: ReturnType<typeof prepareRealizationBatch>) {
  const { periodFrom, periodTo, rows, report } = data;
  const invalid = () => { throw new FinanceReportError('Неполный или повреждённый набор строк реализации.'); };
  if (!rows.length || !isIsoDate(report.from) || !isIsoDate(report.to) ||
      periodFrom.getTime() !== Date.parse(report.from) || periodTo.getTime() !== Date.parse(addDays(report.to, 1))) {
    return invalid();
  }
  const docs = new Map<string, { meta: z.infer<typeof header>; summary: ReportLine[]; posting: ReportLine[] }>();
  let postingCount = 0;
  for (const [i, row] of rows.entries()) {
    const raw = row.raw;
    if (row.tenantId !== ctx.tenantId || row.accountId !== ctx.accountId || row.rowNo !== i + 1 ||
        row.periodFrom.getTime() !== periodFrom.getTime() || row.periodTo.getTime() !== periodTo.getTime() ||
        !raw || (i === 0 ? !isDeepStrictEqual(raw.report, report) : 'report' in raw) ||
        !Array.isArray(raw.postingsBySku)) return invalid();
    const meta = raw.header as z.infer<typeof header>;
    if (!meta?.number) return invalid();
    const doc = docs.get(meta.number) ?? { meta, summary: [], posting: [] };
    if (!isDeepStrictEqual(doc.meta, meta)) return invalid();
    const line = raw as ReportLine;
    const plan = mapRealizationRow(line);
    if (!plan.sku || plan.sku !== row.sku || plan.qty !== row.qty || plan.offerId !== row.offerId ||
        row.logisticsKopecks !== 0 || row.adsKopecks !== 0 ||
        plan.grossKopecks !== row.grossKopecks || plan.commissionKopecks !== row.commissionKopecks) return invalid();
    doc.summary.push(line);
    for (const p of raw.postingsBySku as ReportLine[]) {
      if (!p?.postingNumber || String(p.item?.sku) !== row.sku) return invalid();
      doc.posting.push(p);
      postingCount++;
    }
    docs.set(meta.number, doc);
  }
  const headers = Array.from(docs.values(), (d) => d.meta);
  const evidence = {
    count: rows.length, postingCount, last: report.to, headers, report, verified: !!report.balance,
    units: sumMoney(rows.map((row) => row.qty ?? 0)),
    gross: sumMoney(rows.map((row) => row.grossKopecks ?? 0)),
    commission: sumMoney(rows.map((row) => row.commissionKopecks ?? 0)),
    reports: 1, summaryValid: true, postingsValid: true, revision: null,
  };
  const snapshot = inspectRealization(report.from, evidence);
  if (!snapshot.intact || snapshot.refreshFailed) return invalid();
  for (const doc of docs.values()) {
    // Ozon's line identifiers are unique per document and per file, not a monthly sequence.
    for (const lines of [doc.summary, doc.posting]) {
      const seen = new Set<number>();
      for (const { rowNumber } of lines) {
        if (!Number.isSafeInteger(rowNumber) || rowNumber < 1 || seen.has(rowNumber)) return invalid();
        seen.add(rowNumber);
      }
    }
    checkRealizationPair(doc.summary, doc.posting);
  }
  if (!isDeepStrictEqual(report.totals, documentTotals(Array.from(docs.values()).flatMap((d) => d.summary)))) return invalid();
}
