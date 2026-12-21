// PURPOSE: Publish actor-scoped, immutable product ZIPs independently of the 24-hour download cache.
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lstat, link, mkdir, open, readdir, statfs, unlink, type FileHandle } from 'node:fs/promises';
import { z } from 'zod';
import { ownerKey, scopeKey, type Scope, type Stored } from './cache';
import { ExportIssue, type ExportJob, type ExportOptions } from './types';
import type { CardVersion, HistoryList } from './history-types';
import { maxArchiveBytes } from './zip';

const GiB = 1024 ** 3;
const maxSpace = 48 * GiB;
const maxCount = 512;
const maxOwn = 180;
const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const metadata = z.object({
  owner: hash, account: uuid, scope: hash,
  job: z.object({
    id: uuid, status: z.enum(['ready', 'partial']), stage: z.literal('complete'),
    startedAt: z.string().datetime(), bytes: z.number().int().positive().max(maxArchiveBytes),
    options: z.object({
      scope: z.literal('products'), source: z.literal('api'), photos: z.literal(true),
      videos: z.literal(true), raw: z.literal(true),
    }),
    notes: z.array(z.string().max(3000)).max(80),
    counts: z.object({
      products: z.number().int().min(0), archived: z.number().int().min(0),
      photos: z.number().int().min(0), videos: z.number().int().min(0), reviews: z.literal(0),
      productWarnings: z.number().int().min(0), failedMedia: z.number().int().min(0),
    }),
  }),
});
export function fullCapture(o: ExportOptions) {
  return o.scope === 'products' && o.source === 'api' && o.photos && o.videos && o.raw;
}
export function noVersion() {
  return new ExportIssue('Эта версия карточек недоступна. Обновите список.', 404);
}
const readOnly = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const lowSpace = 'Мало места в истории карточек. Сохранённые версии остаются доступны. Проверьте хранилище на Mac.';
const filePattern = /^([a-f0-9]{64})-([a-f0-9-]{36})\.(zip|json)$/;

async function privatePath(path: string, dir = false) {
  const st = await lstat(path);
  if (!(dir ? st.isDirectory() : st.isFile()) ||
      (process.platform !== 'win32' && (st.uid !== process.getuid?.() || st.mode & 0o077))) {
    throw new ExportIssue('Проверьте права доступа к хранилищу карточек.', 503);
  }
  return st;
}
function asVersion(job: ExportJob): CardVersion {
  const { products, archived, photos, videos, failedMedia, productWarnings } = job.counts;
  return { id: job.id, startedAt: job.startedAt, status: job.status === 'ready' ? 'ready' : 'partial',
    products, archived, photos, videos, failedMedia, productWarnings, bytes: job.bytes, notes: job.notes };
}

export class HistoryStore {
  private gate = Promise.resolve();
  constructor(private readonly root: string) {}
  private async prepare() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await privatePath(this.root, true);
  }
  private file(key: string, id: string, suffix: 'json' | 'zip') {
    if (!uuid.safeParse(id).success || !hash.safeParse(key).success) throw noVersion();
    return join(this.root, key + '-' + id + '.' + suffix);
  }
  private async inspect(key: string, browsing = false) {
    await this.prepare();
    const ids: string[] = [];
    let bytes = 0, count = 0;
    for (const file of await readdir(this.root)) {
      const m = filePattern.exec(file);
      if (!m) continue;
      if (m[3] === 'zip') {
        // A broken pair elsewhere must not prevent opening intact versions. Writes still fail closed.
        try {
          bytes += (await privatePath(join(this.root, file))).size;
          count++;
        } catch (error) {
          if (!browsing) throw error;
        }
      } else if (m[1] === key) ids.push(m[2]);
    }
    const fs = await statfs(this.root);
    return { ids, bytes, count, free: fs.bsize * fs.bavail };
  }
  async quota(scope: Scope) {
    const { ids, bytes, count, free } = await this.inspect(scopeKey(scope));
    if (ids.length >= maxOwn || count >= maxCount || free < 5 * GiB || bytes >= maxSpace)
      throw new ExportIssue(lowSpace, 507);
    return maxSpace - bytes;
  }
  async job(scope: Scope, id: string) {
    try {
      await privatePath(this.root, true);
      const key = scopeKey(scope);
      const path = this.file(key, id, 'json');
      const stat = await privatePath(path);
      if (stat.size > 65536) throw noVersion();
      const file = await open(path, readOnly);
      try {
        const saved = JSON.parse(await file.readFile('utf8')) as Stored;
        if (!metadata.safeParse(saved).success || saved.account !== scope.ozonId ||
            saved.scope !== key || saved.owner !== ownerKey(scope) || saved.job.id !== id) throw noVersion();
        return saved.job;
      } finally { await file.close(); }
    } catch { throw noVersion(); }
  }
  async open(scope: Scope, id: string) {
    const job = await this.job(scope, id);
    let file: FileHandle | undefined;
    try {
      const path = this.file(scopeKey(scope), id, 'zip');
      const expected = await privatePath(path);
      file = await open(path, readOnly);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== job.bytes || stat.ino !== expected.ino) throw noVersion();
      return { job, file, signature: [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':') };
    } catch { await file?.close(); throw noVersion(); }
  }
  async list(scope: Scope): Promise<HistoryList> {
    const { ids, bytes, count, free } = await this.inspect(scopeKey(scope), true);
    const versions: CardVersion[] = [];
    let warning: string | null = (ids.length >= maxOwn * 0.9 || bytes >= maxSpace * 0.9 ||
      count >= maxCount * 0.9 || free < 8 * GiB) ? lowSpace : null;
    for (const id of ids) {
      try {
        const { job, file } = await this.open(scope, id);
        await file.close();
        versions.push(asVersion(job));
      } catch {
        warning = 'Часть сохранённых версий не удалось открыть. Проверьте хранилище на Mac.';
      }
    }
    versions.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
    return { versions, warning };
  }

  // Never replace an existing ZIP. Publish its metadata last, after fsync. A cache sweep only unlinks its own name.
  async save(record: Stored, source: string) {
    if (!metadata.safeParse(record).success) throw new ExportIssue('Не удалось подтвердить состав выгрузки.', 422);
    const before = this.gate;
    let release!: () => void;
    this.gate = new Promise<void>(resolve => { release = resolve; });
    await before;
    try {
      const { scope, job } = record;
      const { ids, bytes, count, free } = await this.inspect(scope);
      const src = await privatePath(source);
      const zip = this.file(scope, job.id, 'zip');
      if (src.size !== job.bytes) throw noVersion();
      const existing = await lstat(zip).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      if (existing && (!existing.isFile() || existing.dev !== src.dev || existing.ino !== src.ino)) throw noVersion();
      if (ids.includes(job.id)) {
        if (!existing) throw noVersion();
        return;
      }
      if (ids.length >= maxOwn || (!existing && (bytes + job.bytes > maxSpace || count >= maxCount)) || free < 5 * GiB)
        throw new ExportIssue(lowSpace, 507);
      const encoded = Buffer.from(JSON.stringify(record));
      if (encoded.length > 65536) throw noVersion();
      if (!existing) await link(source, zip);
      const part = this.file(scope, job.id, 'json') + '.part';
      const out = await open(part, 'wx', 0o600);
      try {
        try { await out.writeFile(encoded); await out.sync(); } finally { await out.close(); }
        await link(part, this.file(scope, job.id, 'json'));
      } finally { await unlink(part); }
    } finally { release(); }
  }
}
export const serverHistory = new HistoryStore(join(homedir(), '.openfinance-ozon-history'));
