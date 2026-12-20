// PURPOSE: Preserve ordered galleries with local relative files, deduplication and explicit missing-media states.
import { createHash } from 'node:crypto';
import { allowedPhotoUrl, allowedVideoUrl, downloadPhoto, downloadVideo } from './media';
import type { ExportCounts, ExportOptions } from './types';
import { ArchiveLimit, type ExportZip } from './zip';

export type Attachment = {
  file: string | null;
  url: string | null;
  status: 'saved' | 'link' | 'blocked' | 'unavailable';
  contentType?: string;
  alternateUrls?: string[];
};
export type Gallery = { photos: Attachment[]; videos: Attachment[] };
export const mediaReaders = { photos: downloadPhoto, videos: downloadVideo };

export class AttachmentStore {
  private cache = new Map<string, Attachment>();
  // Each instance has a distinct privacy boundary. Never reference a private file from site/.
  private files = new Map<string, string>();
  constructor(
    private readonly zip: ExportZip,
    private readonly signal: AbortSignal,
    private readonly options: ExportOptions,
    private readonly counts: ExportCounts,
    private readonly readers = mediaReaders,
    private readonly directory: 'site' | 'private' = 'site',
  ) {}

  async gallery(
    input: { photos: string[]; videos: string[] },
    base: string,
    warnings: string[],
  ): Promise<Gallery> {
    const out: Gallery = { photos: [], videos: [] };
    for (const kind of ['photos', 'videos'] as const) {
      const urls = [...new Set(input[kind])];
      const byFile = new Map<string, Attachment>();
      const photo = kind === 'photos';
      const width = photo ? 4 : 1;
      const allowed = photo ? allowedPhotoUrl : allowedVideoUrl;
      for (let at = 0; at < urls.length; at += width) {
        this.signal.throwIfAborted();
        const batch = await Promise.all(
          urls.slice(at, at + width).map(async (url) => {
            if (this.cache.has(kind + url) || !this.options[kind] || !allowed(url)) return;
            try {
              return await this.readers[kind](url, this.signal);
            } catch {
              this.signal.throwIfAborted();
              return;
            }
          }),
        );
        for (const [position, result] of batch.entries()) {
          const url = urls[at + position];
          let value = this.cache.get(kind + url);
          if (!value) {
            if (this.cache.size >= 200_000) throw new ArchiveLimit();
            if (result) {
              // Different Ozon CDNs can serve identical bytes. Paths alone do not prove equality.
              const key = kind + ':' + createHash('sha256').update(result.bytes).digest('hex');
              let file = this.files.get(key);
              if (!file) {
                file =
                  'media/' + base + '/' + kind + '-' + (at + position + 1) + '.' + result.extension;
                await this.zip.add(this.directory + '/' + file, result.bytes);
                this.files.set(key, file);
                this.counts[kind]++;
              } else {
                this.counts.duplicateMedia++;
                this.counts.savedBytes += result.bytes.length;
              }
              value = { file, url, status: 'saved', contentType: result.contentType };
            } else if (!allowed(url)) {
              value = { file: null, url: null, status: 'blocked' };
            } else {
              value = { file: null, url, status: this.options[kind] ? 'unavailable' : 'link' };
            }
            if (value.status === 'blocked' || value.status === 'unavailable')
              this.counts.failedMedia++;
            // Upper bound the key length even for malformed rich content.
            if (url.length <= 2048) this.cache.set(kind + url, value);
          }
          // Photos shared by different products still belong to each of their galleries.
          // Keep aliases local to this record and leave cached metadata immutable.
          if (value.file && value.url) {
            const prior = byFile.get(value.file);
            if (prior) {
              (prior.alternateUrls ??= []).push(value.url);
              continue;
            }
            const entry = { ...value };
            byFile.set(value.file, entry);
            out[kind].push(entry);
          } else out[kind].push(value);
        }
      }
      const failed = out[kind].filter(
        (v) => v.status === 'blocked' || v.status === 'unavailable',
      ).length;
      if (failed)
        warnings.push(
          (photo ? 'Фото' : 'Видео') +
            ' без файла из-за недоступной или неподдерживаемой ссылки · ' +
            failed +
            '.',
        );
    }
    return out;
  }
}
