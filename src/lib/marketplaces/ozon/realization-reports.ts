// PURPOSE: Acquire both numbered Seller exports, validate identity and download only bounded Ozon files.
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { addDays, isIsoDate } from '@/lib/metrics/period';
import type { OzonClient } from './client';
import { OZON_API_VERSION_MAP as api } from './endpoints';
import {
  checkRealizationPair, FinanceReportError, parseRealizationCsv, type ReportKind, type ReportLine,
} from './realization-csv';

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_DOCUMENTS = 12;
const HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGES = 20;
const MIN_LIFETIME = 60_000;
const TYPES = { summary: 'finance_realization_number', posting: 'finance_realization_number_posting' };
const KINDS: ReportKind[] = ['summary', 'posting'];

export type ReportDocument = { number: string; from: string; to: string };
export type ReportPair = ReportDocument & {
  summary: ReportLine[];
  posting: ReportLine[];
  version: string;
  postingVersion: string;
  /** Ephemeral queue information. Never part of the persisted document. */
  reused?: boolean;
};

/** A proven content mismatch in a cached file is different from a timeout, 403 or pending report. */
export class CachedReportMismatch extends FinanceReportError {}

function validateFile<T>(reused: boolean, validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (reused && error instanceof FinanceReportError) throw new CachedReportMismatch(error.message);
    throw error;
  }
}

/** Retry a proven mismatch at most once. Never retry the write, API errors or an unfinished export. */
export async function retryCachedMismatch<T>(earliest: number, deadline: number, read: (since: number) => Promise<T>) {
  try {
    return await read(earliest);
  } catch (error) {
    const now = Date.now();
    if (!(error instanceof CachedReportMismatch) || now >= deadline) throw error;
    return read(Math.max(now, earliest));
  }
}
type Client = Pick<OzonClient, 'post'>;
const listing = z.object({ reports: z.array(z.object({
  number: z.string().trim().min(1).max(128), from: z.string(), to: z.string(),
})).max(MAX_DOCUMENTS) });

function reportDate(s: string) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  const iso = m && `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  if (!isIsoDate(iso)) throw new FinanceReportError('В номере отчёта Ozon указана неверная дата.');
  return iso;
}

export function parseDocumentList(input: unknown, from: string, to: string): ReportDocument[] {
  const data = listing.safeParse(input);
  if (!data.success) throw new FinanceReportError('Не распознан список отчётов о реализации.');
  const seen = new Set<string>();
  const docs = data.data.reports.map((r) => {
    const start = reportDate(r.from);
    const end = reportDate(r.to);
    if (seen.has(r.number) || start < from || end > to || end < start) {
      throw new FinanceReportError('Повтор номера или период вне запрошенного месяца.');
    }
    seen.add(r.number);
    return { number: r.number, from: start, to: end };
  });
  docs.sort((a, b) => a.from.localeCompare(b.from) || a.number.localeCompare(b.number));
  let next = from;
  for (const doc of docs) {
    if (doc.from !== next) {
      throw new FinanceReportError('Даты документов пересекаются или есть пропуск. Требуется сверка исправлений.');
    }
    next = addDays(doc.to, 1);
  }
  return docs;
}

export function allowedReportUrl(url: string) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password &&
      /^ir(?:-\d{1,4})?\.ozone\.ru$/.test(u.hostname) && !u.hash;
  } catch {
    return false;
  }
}

export async function downloadFinanceFile(url: string, request = fetch, timeout = 60_000) {
  if (!allowedReportUrl(url)) throw new FinanceReportError('Недопустимый адрес файла Ozon.');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.min(timeout, 60_000));
  try {
    // No auth headers, user cookies, redirects, persistent Next cache or signed URLs in diagnostics.
    const res = await request(url, {
      signal: abort.signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
    });
    const length = res.headers.get('content-length');
    if (res.status !== 200 || !res.body || res.headers.has('content-range') ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES))) {
      throw new FinanceReportError('Файл Ozon недоступен, передан частично или больше 32 МБ.');
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new FinanceReportError('Распакованный CSV Ozon больше 32 МБ.');
      chunks.push(value);
    }
    // fetch transparently decodes compressed files. Only an identity length
    // describes the bytes consumed here. Count decoded bytes in either case.
    const encoding = res.headers.get('content-encoding')?.toLowerCase();
    if (!size || (length !== null && (!encoding || encoding === 'identity') && size !== Number(length))) {
      throw new FinanceReportError('Файл Ozon пуст или передан не полностью.');
    }
    const bytes = Buffer.concat(chunks, size);
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      version: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch (e) {
    if (e instanceof FinanceReportError) throw e;
    throw new FinanceReportError('Не удалось получить CSV Ozon. Проверьте доступность и кодировку файла.');
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

const reportType = z.object({ report_type: z.string().trim().min(1) });
const report = reportType.extend({
  code: z.string().trim().min(1).max(512), status: z.string().trim().min(1),
  file: z.string().optional(), created_at: z.string().optional(), expires_at: z.string().optional(),
  additional_data: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
});
type Export = z.infer<typeof report>;
const inProgress = (item: Export) => ['processing', 'waiting', 'pending'].includes(item.status);
function field(info: Export, key: string) {
  const found = info.additional_data?.filter((d) => d.key === key);
  return found?.length === 1 ? found[0].value : undefined;
}

export function matchesReport(info: Export, doc: ReportDocument, kind: ReportKind) {
  return info.report_type === TYPES[kind] && field(info, 'Number') === doc.number &&
    reportDate(field(info, 'StartDate') ?? '') === doc.from &&
    reportDate(field(info, 'StopDate') ?? '') === doc.to &&
    field(info, 'CurrencySysName') === 'RUB';
}

/** The seller's export history survives restarts. Never store a download URL or report code. */
function remaining(deadline: number) {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new FinanceReportError('Время загрузки истекло. При следующем запуске проверим очередь Ozon.');
  return Math.min(30_000, ms);
}

function reusable(item: Export, doc: ReportDocument, kind: ReportKind, earliest: number) {
  return item.status === 'success' && Date.parse(item.expires_at ?? '') > Date.now() + MIN_LIFETIME &&
    Date.parse(item.created_at ?? '') >= earliest && matchesReport(item, doc, kind);
}

function validateQueueEntry(item: Export, earliest: number) {
  if (['error', 'failed', 'cancelled', 'canceled'].includes(item.status)) return;
  const created = Date.parse(item.created_at ?? '');
  const expires = Date.parse(item.expires_at ?? '');
  if (!inProgress(item) && item.status !== 'success') {
    throw new FinanceReportError('Не распознан статус в очереди отчётов Ozon.');
  }
  if (!Number.isFinite(created) || (item.status === 'success' && !Number.isFinite(expires))) {
    throw new FinanceReportError('Не распознаны даты в очереди отчётов Ozon.');
  }
  if (item.status === 'success' && created >= earliest && expires > Date.now() + MIN_LIFETIME &&
      ['Number', 'StartDate', 'StopDate', 'CurrencySysName'].some((name) => !field(item, name)?.trim())) {
    throw new FinanceReportError('Не удалось определить готовый документ в очереди отчётов Ozon.');
  }
}

const historyPage = z.object({ result: z.object({
  reports: z.array(z.unknown()).max(HISTORY_PAGE_SIZE),
  total: z.number().int().safe().nonnegative().optional(),
}) });

async function recentExports(client: Client, doc: ReportDocument, deadline: number, earliest: number) {
  const history: Export[] = [];
  const seen = new Set<string>();
  let count = 0;
  let expected: number | undefined;
  for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
    const r = await client.post(api.reportsList, {
      page, page_size: HISTORY_PAGE_SIZE, report_type: 'ALL',
    }, undefined, { timeoutMs: remaining(deadline), retry: 0 });
    const response = historyPage.safeParse(r);
    if (!response.success) throw new FinanceReportError('Не удалось прочитать очередь отчётов Ozon.');
    const { reports, total } = response.data.result;
    if (total !== undefined) expected = Math.max(expected ?? 0, total);
    count += reports.length;
    if (expected !== undefined && (count > expected || (!reports.length && count < expected))) {
      throw new FinanceReportError('Оборвался список готовых отчётов Ozon. Повторите синхронизацию.');
    }
    for (const raw of reports) {
      // A broken pending entry must not look like permission to place another
      // order. Other report types can have a different metadata schema.
      const type = reportType.safeParse(raw);
      if (!type.success) throw new FinanceReportError('Не распознан тип отчёта в очереди Ozon.');
      const relevant = KINDS.some((kind) => type.data.report_type === TYPES[kind]);
      const entry = report.safeParse(raw);
      if (!entry.success) {
        if (!relevant) continue;
        throw new FinanceReportError('Повреждена запись в очереди отчётов Ozon.');
      }
      const item = entry.data;
      if (seen.has(item.code)) throw new FinanceReportError('Ozon повторил страницу списка отчётов.');
      seen.add(item.code);
      if (!relevant) continue;
      validateQueueEntry(item, earliest);
      history.push(item);
    }
    const end = expected === undefined ? reports.length < HISTORY_PAGE_SIZE : count === expected;
    if (end || KINDS.every((kind) => history.some((item) => reusable(item, doc, kind, earliest)))) {
      return history.sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''));
    }
  }
  // Avoid submitting duplicate export requests if older matching jobs might still exist.
  throw new FinanceReportError('Достигнут лимит страниц списка отчётов Ozon. Отчёты повторно не заказаны.');
}

export async function getNumberedReports(
  client: Client, doc: ReportDocument, deadline: number, earliest = 0,
  download = downloadFinanceFile, pause: (ms: number) => Promise<void> = (ms) => wait(ms),
): Promise<ReportPair> {
  const queue = new Map<ReportKind, string>();
  const reused = new Set<ReportKind>();
  const completed = new Map<ReportKind, { rows: ReportLine[]; version: string }>();
  let delay = 5000;
  let history = await recentExports(client, doc, deadline, earliest);
  while (Date.now() < deadline) {
    let waitingOnOther = false;
    for (const kind of KINDS) {
      if (completed.has(kind)) continue;
      let code = queue.get(kind);
      if (!code) {
        const ready = history.find((item) => reusable(item, doc, kind, earliest));
        if (ready) {
          code = ready.code;
          reused.add(kind);
        } else {
          // During generation, additional_data (including Number) is empty. Wait for
          // a recent request of this type to complete before deciding to create one.
          if (history.some((item) => item.report_type === TYPES[kind] && inProgress(item) &&
            Date.parse(item.created_at ?? '') > Date.now() - 20 * 60_000)) {
            waitingOnOther = true;
            continue;
          }
          const path = kind === 'summary' ? api.realizationSummary : api.realizationPosting;
          const created = await client.post(path, { number: doc.number }, undefined, { retry: 0, timeoutMs: remaining(deadline) });
          const reply = z.object({ code: z.string().trim().min(1).max(512) }).safeParse(created);
          if (!reply.success) throw new FinanceReportError('Ozon ещё не сформировал один из двух отчётов.');
          code = reply.data.code;
        }
        queue.set(kind, code);
      }
      const info = z.object({ result: report }).safeParse(await client.post(api.reportInfo, { code }, undefined, { retry: 0, timeoutMs: remaining(deadline) }));
      if (!info.success || info.data.result.code !== code) throw new FinanceReportError('Не распознан ответ о статусе отчёта.');
      const item = info.data.result;
      if (inProgress(item)) continue;
      if (item.status !== 'success' || !item.file || !matchesReport(item, doc, kind)) {
        throw new FinanceReportError('Не подтверждены тип, номер, даты или валюта готового документа.');
      }
      // A newly issued code should never lead to an older cached file. Some
      // /info responses omit timestamps, others round creation to a whole second.
      if ((item.created_at !== undefined && !(Date.parse(item.created_at) >= Math.floor(earliest / 1000) * 1000)) ||
          (item.expires_at !== undefined && !(Date.parse(item.expires_at) > Date.now()))) {
        throw new FinanceReportError('Ozon вернул устаревший документ или истёк срок ссылки.');
      }
      const { text, version } = await download(item.file, fetch, remaining(deadline));
      const rows = validateFile(reused.has(kind), () => parseRealizationCsv(text, kind));
      completed.set(kind, { rows, version });
    }
    const summary = completed.get('summary');
    const posting = completed.get('posting');
    if (summary && posting) {
      validateFile(reused.size > 0, () => checkRealizationPair(summary.rows, posting.rows));
      return { ...doc, reused: reused.size > 0, summary: summary.rows, posting: posting.rows,
        version: summary.version, postingVersion: posting.version };
    }
    await pause(Math.max(0, Math.min(delay, deadline - Date.now())));
    delay = Math.min(25_000, delay + 5_000);
    if (waitingOnOther) history = await recentExports(client, doc, deadline, earliest);
  }
  throw new FinanceReportError('Ozon ещё готовит документы. Следующая синхронизация проверит очередь повторно.');
}
