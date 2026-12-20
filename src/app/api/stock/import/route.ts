// PURPOSE: /api/stock/import — перенос пользователя с бумаги (§8 шаги 1 и 4).
// GET  ?mode=ozon      → превью «что даст импорт номенклатуры из Ozon»
// GET  ?mode=opening   → шаблон стартового документа с подсказками цен
// POST {unitProductIds, qtyPerUnit?} → выполнить импорт по ЯВНОМУ списку
//
// Автосоздание номенклатуры из канала запрещено (§10 риск 6): POST без
// unitProductIds ничего не делает, «импортировать всё молча» здесь нельзя.

import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { requireStockWrite } from '@/lib/stock/access';
import { ensureStockSetup } from '@/lib/stock/queries';
import {
  getOpeningTemplate,
  previewOzonImport,
  runOzonImport,
} from '@/lib/stock/import-ozon';
import { reconcileAfterStockChange } from '@/lib/stock/ozon-sync';
import { stockErrorResponse } from '@/lib/stock/http';

const BodySchema = z.object({
  unitProductIds: z.array(z.string().uuid()).min(1).max(2000),
  qtyPerUnit: z.record(z.string().uuid(), z.number().int().min(1).max(999)),
  revisions: z.record(z.string().uuid(), z.string().regex(/^[a-f0-9]{64}$/)),
});

export async function GET(req: NextRequest) {
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const ctx = { tenantId: t.ctx.tenantId, userId: t.ctx.userId };
    const mode = new URL(req.url).searchParams.get('mode') ?? 'ozon';

    if (mode === 'opening') {
      const template = await getOpeningTemplate(ctx);
      return NextResponse.json({ ok: true, ...template });
    }

    const preview = await previewOzonImport(ctx);
    return NextResponse.json({ ok: true, ...preview });
  } catch (error) {
    return stockErrorResponse('import', error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const t = await requireStockWrite();
    if (!t.ok) return t.response;
    const ctx = { tenantId: t.ctx.tenantId, userId: t.ctx.userId };

    const parsed = BodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Проверьте выбранные карточки и количество единиц на продажу.',
        },
        { status: 400 },
      );
    }

    // Импортированные товары сразу попадут в блок остатков — местам надо быть.
    await ensureStockSetup(ctx);
    const result = await runOzonImport(ctx, parsed.data);
    const warehouse = result.linksCreated ? await reconcileAfterStockChange(ctx) : null;
    return NextResponse.json({ ok: true, ...result, warehouse });
  } catch (error) {
    return stockErrorResponse('import', error);
  }
}
