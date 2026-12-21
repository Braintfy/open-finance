// PURPOSE: Run bounded exports off the HTTP response in the hub's long-lived Node process.
import { randomUUID } from 'node:crypto';
import type { OzonClient } from '../marketplaces/ozon/client';
import { buildArchive } from './archive';
import { fullCapture, serverHistory, type HistoryStore } from './history-store';
import {
  ExportCache,
  serverCache,
  lifetime,
  metadata,
  missing,
  ownerKey,
  scopeKey,
  storeKey,
  type Actor,
  type Scope,
  type Stored,
} from './cache';
import { reviewCount, ReviewAccessError, ReviewReadError } from './reviews';
import { ReviewCsvError } from './review-csv';
import { ArchiveLimit } from './zip';
import {
  emptyCounts,
  ExportIssue,
  type ExportJob,
  type ExportOptions,
  type ReviewProbe,
} from './types';

type Work = {
  store: string;
  record: Stored;
  controller: AbortController;
  budget: number;
  committing: boolean;
};
const deadline = 6 * 60 * 60 * 1000;
function message(error: unknown) {
  if (
    error instanceof ExportIssue ||
    error instanceof ReviewCsvError ||
    error instanceof ArchiveLimit ||
    error instanceof ReviewAccessError ||
    error instanceof ReviewReadError
  )
    return error.message;
  return 'Не удалось собрать файл. Проверьте подключение к Ozon и свободное место на сервере.';
}

export async function probeReviews(client: OzonClient, signal: AbortSignal): Promise<ReviewProbe> {
  try {
    const count = await reviewCount(client, signal);
    return count === null
      ? { allowed: null, count: null, message: 'Ozon не вернул счётчик. Доступ не подтверждён.' }
      : { allowed: true, count, message: 'Счётчик отзывов доступен.' };
  } catch (error) {
    if (error instanceof ReviewAccessError)
      return { allowed: false, count: null, message: error.message };
    throw error;
  }
}

export class ExportService {
  private active = new Map<string, Work>();
  private recent: Stored[] = [];
  private admission: Promise<void> = Promise.resolve();
  constructor(
    private readonly cache: ExportCache = serverCache,
    private readonly build = buildArchive,
    private readonly versions: HistoryStore | undefined = cache === serverCache ? serverHistory : undefined,
  ) {}

  private async history(scope: Scope, ids: string[]) {
    const key = scopeKey(scope);
    const result: ExportJob[] = this.recent
      .filter((entry) => entry.scope === key && Date.parse(entry.job.expiresAt) > Date.now())
      .map((entry) => structuredClone(entry.job));
    for (const id of ids) {
      const live = this.active.get(id);
      const record = live?.record ?? (await this.cache.load(id));
      if (record?.scope !== key || record.owner !== ownerKey(scope)) continue;
      const job = structuredClone(record.job);
      if (!live && job.status === 'running') {
        job.status = 'failed';
        job.notes = ['Сервер перезапустился во время сборки. Запустите выгрузку заново.'];
      }
      result.push(job);
    }
    return result.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async list(scope: Scope) {
    const { ids } = await this.cache.inspect();
    return this.history(scope, ids);
  }

  async start(scope: Scope, options: ExportOptions, client: OzonClient, files: Uint8Array[] = []) {
    if (typeof AbortSignal.any !== 'function')
      throw new ExportIssue('Обновите Node.js на сервере до версии 20.3 или новее.', 503);
    const store = storeKey(scope);
    if (
      [...this.active.values()].some((w) => w.store === store || w.record.owner === ownerKey(scope))
    )
      throw new ExportIssue('Выгрузка уже выполняется. Обновите список архивов.', 409);
    if (this.active.size >= 2)
      throw new ExportIssue('Сервер собирает два архива. Повторите позже.', 429);
    const job: ExportJob = {
      id: randomUUID(),
      options,
      status: 'running',
      stage: 'checking',
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + lifetime).toISOString(),
      counts: emptyCounts(),
      bytes: 0,
      notes: [],
    };
    const work: Work = {
      store,
      record: metadata(scope, job),
      controller: new AbortController(),
      budget: 0,
      committing: false,
    };
    // Take the account lock before the first async boundary, even across simultaneous browser tabs.
    this.active.set(job.id, work);
    const before = this.admission;
    let admit!: () => void;
    this.admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    try {
      await before;
      const { ids, used, sizes } = await this.cache.inspect(true);
      const previous = await this.history(scope, ids);
      if (
        ids.length >= 128 ||
        previous.filter((j) => ['ready', 'partial'].includes(j.status)).length >= 12
      )
        throw new ExportIssue(
          'Достигнут предел временных выгрузок. Дождитесь истечения срока хранения.',
          429,
        );
      const held = [...this.active.values()].reduce(
        (total, item) => total + Math.max(0, item.budget - (sizes.get(item.record.job.id) ?? 0)),
        0,
      );
      work.budget = await this.cache.capacity(used, held);
      if (this.versions && fullCapture(options)) {
        const remaining = await this.versions.quota(scope);
        if (remaining - held < 32 * 1024 ** 2)
          throw new ExportIssue('Недостаточно места в истории карточек. Сохранённые версии остаются доступны.', 507);
        work.budget = Math.min(work.budget, remaining - held);
      }
      await this.cache.save(work.record);
      const done = this.run(work, client, files);
      return { job: structuredClone(job), done };
    } catch (error) {
      this.active.delete(job.id);
      throw error;
    } finally {
      admit();
    }
  }

  private async run(work: Work, client: OzonClient, files: Uint8Array[]) {
    const { controller, record } = work;
    const { job } = record;
    let signal = controller.signal;
    let hasZip = false;
    let final: ExportJob;
    try {
      signal = AbortSignal.any([controller.signal, AbortSignal.timeout(deadline)]);
      await this.cache.create(
        job,
        signal,
        work.budget,
        async (zip) => {
          await this.build(zip, job, client, signal, files);
        },
        () => {
          work.committing = true;
        },
      );
      hasZip = true;
      // Keep the in-memory snapshot running until the atomic metadata rename succeeds.
      final = {
        ...job,
        status: job.notes.length ? 'partial' : 'ready',
        stage: 'complete',
        expiresAt: new Date(Date.now() + lifetime).toISOString(),
      };
      if (this.versions && fullCapture(job.options)) {
        try {
          await this.versions.save({ ...record, job: final }, this.cache.productArchive(job.id));
        } catch {
          final.status = 'partial';
          final.notes.push('Версия не попала в историю. Скачайте временный ZIP и проверьте свободное место и права на папку.');
        }
      }
      await this.cache.save({ ...record, job: final });
    } catch (error) {
      work.committing = true;
      const notice = controller.signal.aborted
        ? 'Сборка остановлена. Незавершённый архив не выдаётся.'
        : signal.aborted
          ? 'Сборка заняла более 6 часов. Выгрузите товары и отзывы по отдельности.'
          : message(error);
      final = {
        ...job,
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        stage: 'complete',
        bytes: 0,
        notes: [notice],
      };
      await this.cache.discardPending(job.id, hasZip);
      // Failed attempts never use another seller's durable archive quota.
      let own = 0;
      this.recent = [{ ...record, job: final }, ...this.recent]
        .filter(
          (e) =>
            Date.parse(e.job.expiresAt) > Date.now() && (e.owner !== record.owner || ++own <= 4),
        )
        .slice(0, 128);
    } finally {
      this.active.delete(job.id);
      await this.cache.maintain();
    }
    return structuredClone(final);
  }

  cancel(scope: Scope, id: string) {
    const task = this.active.get(id);
    if (!task || task.record.scope !== scopeKey(scope)) throw missing();
    if (task.committing) throw new ExportIssue('Архив уже сохраняется. Обновите список.', 409);
    task.controller.abort();
  }

  async download(actor: Actor, id: string, resolve: (ozonId: string) => Promise<Scope>) {
    await this.cache.inspect();
    const record = await this.cache.load(id);
    if (!record || record.owner !== ownerKey(actor)) throw missing();
    const scope = await resolve(record.account);
    if (record.scope !== scopeKey(scope)) throw missing();
    return { job: record.job, file: await this.cache.openZip(record.job) };
  }
}

const shared = globalThis as typeof globalThis & { ofOzonExports?: ExportService };
export const exportsService = (shared.ofOzonExports ??= new ExportService());
