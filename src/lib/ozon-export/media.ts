// PURPOSE: Download public Ozon photo and video originals without cookies, API keys or redirects.
import dns from 'node:dns';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { isPrivateIp } from '@/lib/ai/vpn/ip-guard';

type Kind = 'photo' | 'video';
type Media = { bytes: Uint8Array; extension: string; contentType: string };
const limits = { photo: 20 * 1024 ** 2, video: 96 * 1024 ** 2 };
const transientCodes = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

// Validate the original authority before URL normalization can discard an explicit :443.
// Only public object paths are allowed. No query credentials, fragments or encoded separators.
function allowed(value: string, kind: Kind): boolean {
  if (typeof value !== 'string' || value.length > 2048) return false;
  const parts = /^https:\/\/([a-z0-9.-]+)(\/[a-z0-9_./~-]+)$/i.exec(value);
  if (!parts || /\/\.{0,2}\//.test(parts[2])) return false;
  const [, host, path] = parts;
  if (kind === 'video') {
    return /^cdnvideo\.v\.ozone\.ru$/i.test(host) && /\.mp4$/i.test(path);
  }
  return (
    /^(?:ir(?:-\d{1,3})?|cdn1?)\.ozone\.ru$/i.test(host) &&
    /\.(?:jpe?g|png|webp|gif|bmp|avif)$/i.test(path)
  );
}

export const allowedPhotoUrl = (url: string) => allowed(url, 'photo');
export const allowedVideoUrl = (url: string) => allowed(url, 'video');

// This is the socket's own resolver. TLS retains the approved host name, and every
// address Node can try (including dual-stack fallback) has passed the same guard.
const publicLookup: LookupFunction = (host, options, callback) => {
  dns.lookup(host, { all: true }, (error, addresses) => {
    if (error) return callback(error, '');
    if (
      !addresses.length ||
      addresses.some(({ address, family }) => isIP(address) !== family || isPrivateIp(address))
    ) {
      return callback(new Error('Недоступный адрес хранилища Ozon.'), '');
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

class MediaError extends Error {
  constructor(
    message: string,
    readonly retryMs = 0,
  ) {
    super(message);
  }
}

// Detect the body independently of the URL suffix. Some CDNs negotiate WebP for .jpg.
export function identify(b: Buffer, kind: Kind): [string, string] {
  const word = (offset: number) => b.toString('latin1', offset, offset + 4);
  const box =
    b.length >= 24 &&
    word(4) === 'ftyp' &&
    b.readUInt32BE(0) >= 16 &&
    b.readUInt32BE(0) % 4 === 0 &&
    b.readUInt32BE(0) <= b.length - 8;
  if (kind === 'video') {
    if (
      box &&
      /^(?:isom|iso[2-9]|mp4[12]|avc1|dash|M4V )$/.test(word(8)) &&
      b.includes('mdat') &&
      b.includes('moov')
    )
      return ['mp4', 'video/mp4'];
  } else if (b.length >= 16) {
    if (
      b.readUIntBE(0, 3) === 0xffd8ff &&
      b.readUInt16BE(b.length - 2) === 0xffd9 &&
      b.includes(Buffer.from([0xff, 0xda]))
    )
      return ['jpg', 'image/jpeg'];
    if (
      b.length >= 45 &&
      b.toString('hex', 0, 8) === '89504e470d0a1a0a' &&
      word(12) === 'IHDR' &&
      word(b.length - 8) === 'IEND'
    )
      return ['png', 'image/png'];
    if (
      word(0) === 'RIFF' &&
      word(8) === 'WEBP' &&
      /^(?:VP8 |VP8L|VP8X)$/.test(word(12)) &&
      b.readUInt32LE(4) === b.length - 8
    )
      return ['webp', 'image/webp'];
    if (/^GIF8[79]a$/.test(b.toString('latin1', 0, 6)) && b.at(-1) === 0x3b)
      return ['gif', 'image/gif'];
    if (
      b.length >= 26 &&
      b.readUInt16BE(0) === 0x424d &&
      b.readUInt32LE(2) === b.length &&
      b.readUInt32LE(10) < b.length
    )
      return ['bmp', 'image/bmp'];
    if (box && /^avi[fs]$/.test(word(8))) return ['avif', 'image/avif'];
  }
  throw new MediaError('Неизвестный формат или повреждённый файл Ozon.');
}

async function read(url: string, kind: Kind, signal: AbortSignal): Promise<Media> {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    https
      .get(
        url,
        {
          agent: false,
          lookup: publicLookup,
          rejectUnauthorized: true,
          signal,
          headers: {
            Accept: kind === 'video' ? 'video/mp4' : 'image/*',
            'Accept-Encoding': 'identity',
          },
        },
        resolve,
      )
      .once('error', reject);
  });
  try {
    if (res.statusCode !== 200) {
      const temporary = [408, 429, 500, 502, 503, 504].includes(res.statusCode ?? 0);
      const wait = Number(res.headers['retry-after'] ?? 0) * 1000;
      throw new MediaError(
        'Хранилище Ozon не выдало файл.',
        temporary && wait >= 0 && wait <= 2000 ? Math.max(350, wait) : 0,
      );
    }
    const encoding = res.headers['content-encoding'];
    if (encoding && encoding !== 'identity')
      throw new MediaError('Неожиданная кодировка файла Ozon.');
    const declared = res.headers['content-length'];
    const max = limits[kind];
    const size = declared === undefined ? null : Number(declared);
    const tooLarge = new MediaError('Недопустимый размер файла Ozon.');
    if (size !== null && (!Number.isSafeInteger(size) || size <= 0 || size > max)) throw tooLarge;
    // Allocate once for a known length. For chunked responses count actual bytes before copying.
    let bytes = Buffer.alloc(size ?? 65536);
    let used = 0;
    for await (const chunk of res) {
      const end = used + chunk.length;
      if (end > (size ?? max)) throw tooLarge;
      if (end > bytes.length) {
        const larger = Buffer.alloc(Math.min(max, Math.max(end, bytes.length * 2)));
        bytes.copy(larger, 0, 0, used);
        bytes = larger;
      }
      bytes.set(chunk, used);
      used = end;
    }
    if (size !== null && used !== size)
      throw new MediaError('Файл Ozon получен не полностью.', 350);
    bytes = bytes.subarray(0, used);
    const [extension, contentType] = identify(bytes, kind);
    const mime = res.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (
      mime &&
      mime !== 'application/octet-stream' &&
      mime !== contentType &&
      !(mime === 'image/jpg' && extension === 'jpg')
    ) {
      throw new MediaError('Тип файла Ozon не соответствует содержимому.');
    }
    return { bytes, extension, contentType };
  } finally {
    res.destroy();
  }
}

function cancelled() {
  return new DOMException('Загрузка файла Ozon отменена.', 'AbortError');
}

async function download(url: string, kind: Kind, signal: AbortSignal): Promise<Media> {
  if (signal.aborted) throw cancelled();
  if (!allowed(url, kind)) throw new MediaError('Ссылка на файл Ozon не разрешена.');
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(kind === 'video' ? 45000 : 15000);
    try {
      const file = await read(url, kind, AbortSignal.any([signal, timeout]));
      if (signal.aborted) throw cancelled();
      return file;
    } catch (error) {
      if (signal.aborted) throw cancelled();
      const transient =
        timeout.aborted || transientCodes.has((error as NodeJS.ErrnoException)?.code ?? '');
      // Never propagate request errors, Location headers, remote payloads or caller abort reasons.
      const safe =
        error instanceof MediaError
          ? error
          : new MediaError('Не удалось получить файл из хранилища Ozon.', transient ? 350 : 0);
      if (attempt > 0 || !safe.retryMs) throw safe;
      await delay(safe.retryMs, undefined, { signal }).catch(() => {
        throw cancelled();
      });
    }
  }
}

export async function downloadPhoto(url: string, signal: AbortSignal): Promise<Media> {
  return download(url, 'photo', signal);
}

export async function downloadVideo(url: string, signal: AbortSignal): Promise<Media> {
  return download(url, 'video', signal);
}
