// PURPOSE: Stream only the authenticated ZIP, with bounded backpressure and single-range resume.
import type { FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { ExportJob } from './types';

export const privateHeaders = {
  'Cache-Control': 'private, no-store, no-transform',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export function rangeFor(header: string | null, size: number) {
  if (header === null) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const first = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const last = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (first > last || first >= size) return;
  return { start: first, end: last };
}

export async function archiveResponse(req: Request, job: ExportJob, file: FileHandle) {
  const date = job.startedAt.slice(0, 10);
  const name = 'ozon-' + job.options.scope + '-' + date + '-' + job.id.slice(0, 8) + '.zip';
  return sendRange(req, file, job.bytes, 0, 'application/zip', 'attachment; filename="' + name + '"');
}

export async function sendRange(req: Request, file: FileHandle, size: number, offset: number, mime: string, disposition: string) {
  const header = req.headers.get('range');
  const range = rangeFor(header, size);
  if (!range) {
    await file.close();
    return new Response(null, {
      status: 416,
      headers: { ...privateHeaders, 'Content-Range': 'bytes */' + size },
    });
  }
  const { start, end } = range;
  const headers = {
    ...privateHeaders,
    'Content-Type': mime,
    'Content-Disposition': disposition,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    ...(header && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size }),
  };
  if (req.method === 'HEAD') {
    await file.close();
    return new Response(null, { status: header ? 206 : 200, headers });
  }
  const stream = file.createReadStream({ start: offset + start, end: offset + end, autoClose: true, signal: req.signal });
  const body = Readable.toWeb(stream, {
    strategy: { highWaterMark: 512 * 1024, size: (chunk) => chunk.byteLength },
  });
  return new Response(body as ReadableStream<Uint8Array>, { status: header ? 206 : 200, headers });
}
