// PURPOSE: Narrow same-origin commands and bounded multipart uploads. Tenant and seller identity stay on the server.
import { z } from 'zod';
import { ExportIssue, maxCsvBytes, maxCsvFiles } from './types';

const id = z.string().uuid();
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), ozonId: id }).strict(),
  z.object({ action: z.literal('probe'), ozonId: id }).strict(),
  z.object({ action: z.literal('cancel'), ozonId: id, id }).strict(),
  z
    .object({
      action: z.literal('start'),
      ozonId: id,
      options: z
        .object({
          scope: z.enum(['all', 'products', 'reviews']),
          source: z.enum(['api', 'csv']),
          photos: z.boolean(),
          videos: z.boolean(),
          raw: z.boolean(),
        })
        .strict(),
    })
    .strict(),
]);

export function guardRequest(req: Request) {
  const site = req.headers.get('sec-fetch-site');
  const origin = req.headers.get('origin');
  if (
    (site && site !== 'same-origin' && site !== 'none') ||
    (req.method === 'POST' && req.headers.get('x-ozon-export') !== '1') ||
    (origin &&
      (!URL.canParse(origin) ||
        new URL(origin).host !== (req.headers.get('host') || new URL(req.url).host)))
  )
    throw new ExportIssue('Откройте выгрузку в Open Finance.', 403);
}

const invalid = () => new ExportIssue('Проверьте параметры выгрузки и выбранные файлы.');
const large = () =>
  new ExportIssue('Уменьшите объём запроса. Суммарный размер CSV не должен превышать 22 МиБ.', 413);

export async function bounded(req: Request, limit: number, tooLarge = large) {
  if (Number(req.headers.get('content-length')) > limit) throw tooLarge();
  const reader = req.body?.getReader();
  if (!reader) throw invalid();
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > limit || parts.length >= 8192) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(next.value);
  }
  return Buffer.concat(parts);
}

export function isUpload(req: Request) {
  return /^multipart\//i.test(req.headers.get('content-type') ?? '');
}

export async function readExportRequest(req: Request) {
  guardRequest(req);
  if (new URL(req.url).search) throw invalid();
  const type = req.headers.get('content-type') ?? '';
  const form = /^multipart\/form-data;\s*boundary="?([a-zA-Z0-9_.-]{8,80})"?$/i.exec(type);
  if (!form && !/^application\/json(?:;\s*charset=utf-8)?$/i.test(type)) throw invalid();
  const data = await bounded(req, form ? maxCsvBytes + 256 * 1024 : 4096);
  const files: Uint8Array[] = [];
  try {
    let body: string;
    if (form) {
      const marker = Buffer.from('--' + form[1]);
      let count = 0;
      for (let i = data.indexOf(marker); i >= 0; i = data.indexOf(marker, i + marker.length))
        if (++count > maxCsvFiles + 2) throw invalid();
      const parsed = await new Response(data, { headers: { 'Content-Type': type } }).formData();
      const meta = parsed.get('command');
      if (typeof meta !== 'string' || meta.length > 4096 || parsed.getAll('command').length !== 1)
        throw invalid();
      body = meta;
      let bytes = 0;
      for (const [key, file] of parsed) {
        if (key === 'command') continue;
        if (
          key !== 'file' ||
          typeof file === 'string' ||
          !file.size ||
          !/\.csv$/i.test(file.name) ||
          files.length >= maxCsvFiles
        )
          throw invalid();
        bytes += file.size;
        if (bytes > maxCsvBytes) throw large();
        files.push(new Uint8Array(await file.arrayBuffer()));
      }
      if (!files.length) throw invalid();
    } else body = data.toString('utf8');
    const input = command.parse(JSON.parse(body));
    const csv = input.action === 'start' && input.options.source === 'csv';
    if (csv !== !!files.length || (csv && input.options.scope === 'products')) throw invalid();
    return { input, files };
  } catch (error) {
    if (error instanceof ExportIssue) throw error;
    throw invalid();
  }
}

export function downloadId(req: Request) {
  guardRequest(req);
  const params = new URL(req.url).searchParams;
  const result = id.safeParse(params.get('id'));
  if (!result.success || [...params].length !== 1) throw invalid();
  return result.data;
}
