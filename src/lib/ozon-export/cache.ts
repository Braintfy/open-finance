// PURPOSE: Expiring private ZIP files for one self-hosted server, never under a static or public path.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { lstat, mkdir, open, readdir, rename, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ExportIssue, type ExportJob } from './types';
import { ExportZip, maxArchiveBytes } from './zip';

export type Actor = { tenantId: string; userId: string };
export type Scope = Actor & { ozonId: string; clientId: string };
export type Stored = { owner: string; account: string; scope: string; job: ExportJob };
export const lifetime = 24 * 60 * 60 * 1000;
const maxBytes = 20 * 1024 ** 3;
const reserve = 5 * 1024 ** 3;
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const ownFile = new RegExp('^ozon-(' + uuid + ')\\.(zip|part|json|tmp)$');
const validId = new RegExp('^' + uuid + '$');
const tag = (...values: string[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function ownerKey(a: Actor) {
  return tag(a.tenantId, a.userId);
}
export function scopeKey(s: Scope) {
  return tag(ownerKey(s), s.ozonId, s.clientId);
}
export function storeKey(s: Scope) {
  return tag(s.tenantId, s.clientId);
}
export function metadata(s: Scope, job: ExportJob): Stored {
  return { owner: ownerKey(s), account: s.ozonId, scope: scopeKey(s), job };
}

export function missing() {
  return new ExportIssue('Архив недоступен или срок хранения истёк.', 404);
}
function quota() {
  return new ExportIssue(
    'Недостаточно места для нового архива. Проверьте свободное место на сервере и сроки хранения.',
    507,
  );
}
const noFollow = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

type Sweep = { nextSweep: number; timer?: NodeJS.Timeout };

export class ExportCache {
  constructor(
    private readonly root: string,
    private readonly sweep: Sweep = { nextSweep: 0 },
  ) {}

  private schedule(delay: number) {
    if (this.sweep.timer) clearTimeout(this.sweep.timer);
    // A different process may finish an export after an empty scan or a worker restart.
    const recheck = Math.min(60 * 60_000, Math.max(1000, delay));
    this.sweep.timer = setTimeout(() => void this.maintain(), recheck);
    this.sweep.timer.unref();
  }

  async maintain() {
    try {
      await this.inspect(true);
    } catch {
      console.warn('[ozon-export] Cache inspection failed. Check private storage.');
      this.schedule(15 * 60_000);
    }
  }

  private path(id: string, ext: 'part' | 'zip' | 'json' | 'tmp') {
    if (!validId.test(id)) throw missing();
    return join(this.root, 'ozon-' + id + '.' + ext);
  }
  productArchive(id: string) {
    return this.path(id, 'zip');
  }

  private async available() {
    const space = await statfs(this.root);
    return space.bsize * space.bavail - reserve;
  }

  async inspect(force = false) {
    await mkdir(this.root, { mode: 0o700, recursive: true });
    const folder = await lstat(this.root);
    if (
      !folder.isDirectory() ||
      folder.isSymbolicLink() ||
      (process.platform !== 'win32' && (folder.mode & 0o077 || folder.uid !== process.getuid?.()))
    )
      throw new ExportIssue('Проверьте права на папку временных выгрузок.', 503);

    const now = Date.now();
    const sweep = force || this.sweep.nextSweep <= now;
    const ids: string[] = [];
    const sizes = new Map<string, number>();
    let used = 0;
    let expires = Infinity;
    for (const name of await readdir(this.root)) {
      const match = ownFile.exec(name);
      if (!match) continue;
      const path = join(this.root, name);
      const st = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!st?.isFile()) continue;
      const expiry = st.mtimeMs + lifetime;
      if (sweep && expiry <= now) {
        try {
          await unlink(path);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          // Do not grant space that has not actually been reclaimed.
          expires = Math.min(expires, now + 15 * 60_000);
          console.warn('[ozon-export] Expired file remains. Check private storage.');
        }
      }
      if (match[2] === 'json') ids.push(match[1]);
      if (match[2] === 'zip' || match[2] === 'part') {
        used += st.size;
        sizes.set(match[1], st.size);
      }
      if (expiry > now) expires = Math.min(expires, expiry);
    }
    if (sweep) {
      this.sweep.nextSweep = now + 60_000;
      this.schedule(expires - now + 1000);
    }
    return { ids, used, sizes };
  }

  async load(id: string): Promise<Stored | undefined> {
    const file = await open(this.path(id, 'json'), noFollow).catch(() => null);
    if (!file) return;
    try {
      const st = await file.stat();
      if (!st.isFile() || st.size > 64 * 1024) return;
      const record = JSON.parse(await file.readFile('utf8')) as Stored;
      if (
        record.job?.id !== id ||
        !validId.test(record.account) ||
        !(Date.parse(record.job.expiresAt) > Date.now())
      )
        return;
      return record;
    } catch {
      return;
    } finally {
      await file.close();
    }
  }

  async save(record: Stored) {
    const id = record.job.id;
    const temp = this.path(id, 'tmp');
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(record));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, this.path(id, 'json'));
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    this.sweep.nextSweep = 0;
  }

  // Only for a new job whose terminal metadata was never committed.
  async discardPending(id: string, hasZip: boolean) {
    for (const suffix of ['json', ...(hasZip ? (['zip'] as const) : [])] as const) {
      await unlink(this.path(id, suffix)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT')
          console.warn('[ozon-export] Incomplete export remains in cache.');
      });
    }
  }

  async capacity(used: number, held: number) {
    const budget = Math.min(
      maxArchiveBytes,
      maxBytes - used - held,
      (await this.available()) - held,
    );
    if (budget < 32 * 1024 ** 2) throw quota();
    return budget;
  }

  async create(
    job: ExportJob,
    signal: AbortSignal,
    limit: number,
    build: (zip: ExportZip) => Promise<void>,
    commit: () => void,
  ) {
    const part = this.path(job.id, 'part');
    const file = await open(part, 'wx', 0o600);
    let nextCheck = 0;
    try {
      try {
        const zip = new ExportZip(
          async (chunk) => {
            if (job.bytes + chunk.length >= nextCheck) {
              if ((await this.available()) < chunk.length) throw quota();
              nextCheck = job.bytes + chunk.length + 32 * 1024 ** 2;
            }
            await file.writeFile(chunk);
            job.bytes += chunk.length;
          },
          signal,
          limit,
        );
        await build(zip);
        signal.throwIfAborted();
        await file.sync();
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      commit();
      await rename(part, this.path(job.id, 'zip'));
    } catch (error) {
      await unlink(part).catch(() => {});
      throw error;
    }
  }

  async openZip(job: ExportJob) {
    if (!['ready', 'partial'].includes(job.status) || Date.parse(job.expiresAt) <= Date.now())
      throw missing();
    const file = await open(this.path(job.id, 'zip'), noFollow).catch(() => null);
    if (!file) throw missing();
    const st = await file.stat().catch(() => null);
    if (!st?.isFile() || st.size !== job.bytes) {
      await file.close();
      throw missing();
    }
    return file;
  }
}

// Instrumentation and API routes have different bundles. Share scheduling only.
// Each caller must receive local ExportIssue and ArchiveLimit instances.
const shared = globalThis as typeof globalThis & { ofOzonExportSweep?: Sweep };
export const serverCache = new ExportCache(
  join(homedir(), '.openfinance-ozon-exports'),
  (shared.ofOzonExportSweep ??= { nextSweep: 0 }),
);
