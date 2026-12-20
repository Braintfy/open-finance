// PURPOSE: Read and explicitly save Ozon AI reports for a single authorized shop.
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { validReportPeriodKey } from '@/lib/blocks/catalog/unit-ozon-ai-insights-types';
import { hasOzonAccount, listReports, saveReport } from '@/lib/marketplaces/ozon/ai-insights-queries';

export const runtime = 'nodejs';

const InsightSchema = z.object({
  type: z.enum(['positive', 'warning', 'danger', 'info']),
  category: z.enum(['revenue', 'ads', 'products', 'stock', 'returns', 'general']),
  kind: z.enum(['action', 'observation', 'opportunity', 'info']).optional(),
  title: z.string().min(1).max(300),
  description: z.string().max(2000),
  metric: z.string().max(120).optional(),
  priority: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  sku: z.string().max(120).optional(),
  productName: z.string().max(300).optional(),
  tags: z.array(z.string().max(60)).max(6).optional(),
  recommendation: z
    .object({
      action: z.string().max(300),
      basis: z.string().max(500),
      expectedEffect: z.string().max(500),
    })
    .optional(),
});

const ScopeSchema = z.object({
  blockId: z.string().trim().min(1).max(64),
  accountId: z.string().uuid(),
});

const SaveSchema = ScopeSchema.extend({
  periodKey: z.string().max(64).refine(validReportPeriodKey),
  model: z.string().max(120).nullable(),
  summary: z.string().max(4000),
  insights: z.array(InsightSchema).max(40),
  overwriteId: z.string().uuid().optional(),
}).strict().refine((v) => !!v.summary.trim() || v.insights.length > 0);

export async function GET(req: NextRequest) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const { tenantId, userId } = auth.ctx;
  const params = new URL(req.url).searchParams;
  const scope = ScopeSchema.safeParse({ blockId: params.get('blockId'), accountId: params.get('accountId') });
  if (!scope.success) return NextResponse.json({ ok: false }, { status: 400 });
  try {
    if (!await hasOzonAccount(tenantId, scope.data.accountId)) {
      return NextResponse.json({ ok: false }, { status: 404 });
    }
    const reports = await listReports({ tenantId, userId, ...scope.data });
    return NextResponse.json({ ok: true, reports }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const { tenantId, userId } = auth.ctx;
  const body = SaveSchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ ok: false }, { status: 400 });
  try {
    if (!await hasOzonAccount(tenantId, body.data.accountId)) {
      return NextResponse.json({ ok: false }, { status: 404 });
    }
    const result = await saveReport({ tenantId, userId, ...body.data });
    return NextResponse.json(result, { status: result.ok ? 201 : 409 });
  } catch {
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
