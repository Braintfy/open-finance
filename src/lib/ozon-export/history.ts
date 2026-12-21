// PURPOSE: Read-only comparison and bounded, authenticated media delivery from trusted local exports.
import type { Scope } from './cache';
import { scopeKey } from './cache';
import { archiveResponse, sendRange } from './download';
import { readCatalogue, compareCards, showCard, type Catalogue } from './history-cards';
import { noVersion, serverHistory, type HistoryStore } from './history-store';
import { readEntry } from './history-zip';
import { identify } from './media';
import type { VersionRequest } from './history-types';
import { ExportIssue } from './types';

type Index = { data: Catalogue; checked: Map<number, string>; until: number };
type Source = Awaited<ReturnType<HistoryStore['open']>>;
const mib = 1024 ** 2;

export class CardReader {
  private cached = new Map<string, Index>();
  private loads = new Map<string, Promise<Index>>();
  private mediaBytes = 0;
  constructor(private readonly store: HistoryStore) {}

  // Check the actor, current store identity and the file again even on a cache hit.
  private index(scope: Scope, source: Source) {
    const key = scopeKey(scope) + ':' + source.job.id + ':' + source.signature;
    for (const [k, entry] of this.cached) if (entry.until < Date.now()) this.cached.delete(k);
    const hit = this.cached.get(key);
    if (hit) return hit;
    const active = this.loads.get(key);
    if (active) return active;
    if (this.loads.size >= 3) throw new ExportIssue('Открываем другие версии. Повторите через несколько секунд.', 429);
    const pending = readCatalogue(source.file, source.job, scope.ozonId).then(data => {
      const entry: Index = { data, checked: new Map(), until: Date.now() + 120_000 };
      let weight = data.weight;
      for (const row of this.cached.values()) weight += row.data.weight;
      for (const [k, row] of this.cached) {
        if (weight <= 48 * mib && this.cached.size < 5) break;
        this.cached.delete(k);
        weight -= row.data.weight;
      }
      this.cached.set(key, entry);
      return entry;
    }).finally(() => this.loads.delete(key));
    this.loads.set(key, pending);
    return pending;
  }

  // A download must use this exact snapshot, never the comparison union or the live Seller API.
  async catalogue(scope: Scope, id: string) {
    const source = await this.store.open(scope, id);
    try {
      const { data } = await this.index(scope, source);
      return { data, capturedAt: source.job.startedAt };
    } finally {
      await source.file.close();
    }
  }

  async query(scope: Scope, input: VersionRequest) {
    if (input.ozonId !== scope.ozonId) throw noVersion();
    const list = await this.store.list(scope);
    if (input.action === 'versions') return list;
    const index = list.versions.findIndex(v => v.id === input.id);
    if (index < 0) throw noVersion();
    const previousId = list.versions[index + 1]?.id ?? null;
    const open: Source[] = [];
    const read = async (id: string) => {
      const source = await this.store.open(scope, id);
      open.push(source);
      return { file: source.file, catalogue: (await this.index(scope, source)).data };
    };
    try {
      const current = await read(input.id);
      let previous: Awaited<ReturnType<typeof read>> | null = null;
      let comparisonWarning: string | undefined;
      if (previousId) {
        try {
          previous = await read(previousId);
        } catch (error) {
          if (!(error instanceof ExportIssue) || ![404, 413, 422].includes(error.status)) throw error;
          comparisonWarning = 'Предыдущую версию не удалось прочитать. Показываем выбранную без сравнения.';
        }
      }
      if (input.action === 'cards') {
        const page = compareCards(
          current.catalogue, previous?.catalogue ?? null,
          comparisonWarning ? { ...input, filter: 'all' } : input, previous ? previousId : null,
        );
        return comparisonWarning ? { ...page, comparisonWarning } : page;
      }
      const result = await showCard(current, previous, input.productId);
      if (comparisonWarning) result.comparisonWarning = comparisonWarning;
      if (!result.current && !result.previous) throw noVersion();
      return result;
    } finally { await Promise.all(open.map(s => s.file.close())); }
  }

  async download(scope: Scope, req: Request, id: string, media?: number) {
    const source = await this.store.open(scope, id);
    const { job, file } = source;
    try {
      if (media == null) return await archiveResponse(req, job, file);
      const { data, checked } = await this.index(scope, source);
      const entry = data.media[media];
      if (!entry) throw noVersion();
      let mime = checked.get(media);
      if (!mime) {
        if (this.mediaBytes + entry.size > 112 * mib)
          throw new ExportIssue('Подождите завершения загрузки предыдущих файлов.', 429);
        this.mediaBytes += entry.size;
        try {
          const bytes = await readEntry(file, entry);
          const [extension, type] = identify(bytes, entry.name.endsWith('.mp4') ? 'video' : 'photo');
          if (!entry.name.endsWith('.' + extension)) throw noVersion();
          mime = type;
          checked.set(media, type);
        } finally { this.mediaBytes -= entry.size; }
      }
      return await sendRange(req, file, entry.size, entry.start, mime, 'inline');
    } catch (error) { await file.close(); throw error; }
  }
}

export const cardReader = new CardReader(serverHistory);
