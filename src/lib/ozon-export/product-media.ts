// PURPOSE: Collect ordered media candidates from seller galleries, complex attributes and rich content.
import type { OzonRow } from '../product-transfer/ozon-fields';
import type { ExportAttribute } from './product-labels';
import { asRow } from './product-source';

type Media = 'photo' | 'video';
function fieldKind(key: string): Media | undefined {
  if (/poster|thumb|preview|image|picture|photo|avatar|картин|изображ|фото/i.test(key))
    return 'photo';
  if (/video|видео/i.test(key)) return 'video';
  if (/cover|обложк/i.test(key)) return 'photo';
}

// Only collect links here. The archive writer must apply its own download allowlist.
export function productMedia(
  records: OzonRow[],
  attributes: ExportAttribute[],
  description: string,
  warnings: Set<string>,
) {
  const photos = new Set<string>();
  const videos = new Set<string>();
  function add(input: string, kind?: Media) {
    const candidate = input.trim();
    if (!candidate) return;
    if (!/^https?:\/\//i.test(candidate)) {
      if (kind && /^(?:[a-z]+:|\/\/)/i.test(candidate))
        warnings.add(
          'Часть ссылок на медиа не подходит для загрузки. Они сохранены в исходных данных.',
        );
      return;
    }
    try {
      const url = new URL(candidate);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        /[\u0000-\u0020\\]/.test(candidate)
      )
        throw new Error();
      const path = url.pathname;
      if (/\.(?:mp4|m4v|mov|webm|m3u8|avi|mkv|mpd)$/i.test(path)) kind = 'video';
      else if (/\.(?:jpe?g|webp|png|bmp|gif|svg|avif|tiff?|heic)$/i.test(path)) kind = 'photo';
      if (kind === 'video') videos.add(candidate);
      if (kind === 'photo') photos.add(candidate);
    } catch {
      warnings.add(
        'Часть ссылок на медиа не подходит для загрузки. Они сохранены в исходных данных.',
      );
    }
  }

  function collect(data: unknown, kind?: Media, rich = false) {
    const queue: { value: unknown; kind?: Media }[] = [{ value: data, kind }];
    for (const item of queue) {
      const value = item.value;
      if (Array.isArray(value)) {
        for (const child of value) queue.push({ value: child, kind: item.kind });
      } else if (asRow(value)) {
        for (const [name, child] of Object.entries(value)) {
          if (/^(?:error|errors|message)$/i.test(name)) continue;
          const hint = fieldKind(name) ?? item.kind;
          if (rich || hint || /^(url|link|src|original|source)/i.test(name))
            queue.push({ value: child, kind: hint });
        }
      } else if (typeof value === 'string') add(value, item.kind);
    }
  }

  function html(text: string) {
    for (const tag of text.matchAll(/<(img|video|source)\b[^<>]*>/gi)) {
      for (const attr of tag[0].matchAll(
        /\s(src|poster)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi,
      )) {
        const url = (attr[2] ?? attr[3] ?? attr[4]).replaceAll('&amp;', '&');
        add(url, /poster/i.test(attr[1]) || /img/i.test(tag[1]) ? 'photo' : 'video');
      }
    }
  }

  for (const row of records) collect(row.primary_image ?? row.primary_photo, 'photo');
  for (const row of records) {
    collect(row.images, 'photo');
    collect(row.photo, 'photo');
  }
  for (const row of records) {
    for (const [key, value] of Object.entries(row)) {
      const kind = fieldKind(key);
      if (kind) collect(value, kind);
    }
  }
  for (const field of attributes) {
    const kind = field.id === '21841' || field.id === '21845' ? 'video' : fieldKind(field.name);
    for (const value of field.values) {
      const candidate = value.trim();
      if (/^[{[]/.test(candidate)) {
        try {
          collect(JSON.parse(candidate), kind, true);
        } catch {
          if (/rich|рич/i.test(field.name))
            warnings.add('Не удалось разобрать медиа в рич-контенте. Исходная строка сохранена.');
        }
      } else {
        add(candidate, kind);
        if (candidate.includes('<')) html(candidate);
      }
    }
  }
  html(description);
  return { photos: [...photos], videos: [...videos] };
}
