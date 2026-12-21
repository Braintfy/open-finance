// PURPOSE: Download a derived file from a saved catalog. No Ozon call, publishing or edit to the source ZIP.
import { authorize, failure, limit, source } from '@/lib/ozon-export/authorize';
import { catalogRequest, selectCatalog } from '@/lib/ozon-export/catalog-selection';
import { createCatalogFile } from '@/lib/ozon-export/catalog-formats';
import { privateHeaders } from '@/lib/ozon-export/download';
import { cardReader } from '@/lib/ozon-export/history';
import { ExportIssue } from '@/lib/ozon-export/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Bound simultaneous workbook construction independently of the per-user request rate.
const building = new Set<string>();

export async function POST(req: Request) {
  try {
    const actor = await authorize();
    await limit(actor, 'catalog-file', 12);
    const input = await catalogRequest(req);
    const { scope } = await source(actor, input.ozonId);
    const key = actor.tenantId + ':' + actor.userId;
    if (building.has(key) || building.size >= 2)
      throw new ExportIssue('Готовится другой файл. Повторите через несколько секунд.', 429);
    building.add(key);
    try {
      const { products, capturedAt, conflicts } = await selectCatalog(cardReader, scope, input);
      req.signal.throwIfAborted();
      const { bytes, filename, mime } = await createCatalogFile(input.format, products, capturedAt, conflicts);
      if (!bytes.length || !/^[a-zA-Z0-9_-]{1,90}\.(xlsx|xml|yml)$/.test(filename))
        throw new ExportIssue('Не удалось сформировать файл.', 500);
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...privateHeaders, 'Content-Type': mime, 'Content-Length': String(bytes.length),
          'Content-Disposition': 'attachment; filename="' + filename + '"',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      });
    } finally {
      building.delete(key);
    }
  } catch (error) { return failure(error); }
}
