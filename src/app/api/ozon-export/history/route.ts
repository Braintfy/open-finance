// PURPOSE: Browse private, immutable Ozon product versions. Read access is checked for every image and byte range.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorize, failure, source, limit } from '@/lib/ozon-export/authorize';
import { bounded, guardRequest } from '@/lib/ozon-export/request';
import { cardReader } from '@/lib/ozon-export/history';
import { privateHeaders } from '@/lib/ozon-export/download';
import { ExportIssue } from '@/lib/ozon-export/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const id = z.string().uuid();
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('versions'), ozonId: id }).strict(),
  z.object({
    action: z.literal('cards'), ozonId: id, id, page: z.number().int().positive().max(5000),
    q: z.string().max(120), filter: z.enum(['all', 'added', 'removed', 'changed', 'unchanged']),
  }).strict(),
  z.object({ action: z.literal('card'), ozonId: id, id, productId: z.string().regex(/^[1-9]\d{0,31}$/) }).strict(),
]);
const downloadSchema = z.object({
  id, ozonId: id, media: z.string().regex(/^(0|[1-9]\d{0,6})$/).optional(),
}).strict();
function invalid() { return new ExportIssue('Проверьте параметры истории карточек.'); }

export async function POST(req: Request) {
  try {
    guardRequest(req);
    const actor = await authorize();
    if (new URL(req.url).search || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers.get('content-type') ?? ''))
      throw invalid();
    const body = await bounded(req, 2048);
    let raw: unknown;
    try { raw = JSON.parse(body.toString('utf8')); } catch { throw invalid(); }
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) throw invalid();
    const { scope } = await source(actor, parsed.data.ozonId);
    const data = await cardReader.query(scope, parsed.data);
    return NextResponse.json({ ok: true, data }, { headers: privateHeaders });
  } catch (e) { return failure(e); }
}

export async function GET(req: Request) {
  try {
    guardRequest(req);
    const params = new URL(req.url).searchParams;
    const parsed = downloadSchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || [...params].length !== Object.keys(parsed.data).length) throw invalid();
    const { id, ozonId, media } = parsed.data;
    const actor = await authorize(media != null);
    if (media == null) await limit(actor, 'version-download', 24);
    const { scope } = await source(actor, ozonId);
    return await cardReader.download(scope, req, id, media == null ? undefined : Number(media));
  } catch (e) { return failure(e); }
}
export const HEAD = GET;
