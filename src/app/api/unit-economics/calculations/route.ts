// PURPOSE: API сохранённых расчётов unit_calculations.

import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import {
  listUnitCalculations,
  saveUnitCalculation,
} from '@/lib/unit-economics/queries';
import type {
  UnitCalculationMode,
  UnitMarketplace,
} from '@/lib/db/schema/unit-economics';

const ALLOWED_MP: UnitMarketplace[] = ['ozon', 'yandex'];
const ALLOWED_MODES: UnitCalculationMode[] = [
  'ozon_fbo',
  'ozon_fbs',
  'yandex_fby',
  'yandex_fbs',
  'yandex_dbs',
  'yandex_express',
];

export async function GET(req: NextRequest) {
  const tenant = await requireTenantRoute();
  if (!tenant.ok) return tenant.response;
  const url = new URL(req.url);
  const mp = url.searchParams.get('marketplace');
  const marketplace = mp && (ALLOWED_MP as string[]).includes(mp) ? (mp as UnitMarketplace) : undefined;
  const calculations = await listUnitCalculations({
    tenantId: tenant.ctx.tenantId,
    marketplace,
  });
  return NextResponse.json({ ok: true, calculations });
}

export async function POST(req: NextRequest) {
  const tenant = await requireTenantRoute();
  if (!tenant.ok) return tenant.response;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: 'Invalid body' }, { status: 400 });

  const mp = body.marketplace;
  if (typeof mp !== 'string' || !(ALLOWED_MP as string[]).includes(mp)) {
    return NextResponse.json({ ok: false, error: 'Invalid marketplace' }, { status: 400 });
  }
  const mode = body.mode;
  if (typeof mode !== 'string' || !(ALLOWED_MODES as string[]).includes(mode) || !mode.startsWith(`${mp}_`)) {
    return NextResponse.json({ ok: false, error: 'Invalid mode' }, { status: 400 });
  }
  const productId = z.string().uuid().nullish().safeParse(body.productId);
  if (!productId.success) {
    return NextResponse.json({ ok: false, error: 'Invalid product ID' }, { status: 400 });
  }

  const calc = await saveUnitCalculation({
    tenantId: tenant.ctx.tenantId,
    userId: tenant.ctx.userId,
    productId: productId.data ?? null,
    marketplace: mp as UnitMarketplace,
    mode: mode as UnitCalculationMode,
    tariffVersion: typeof body.tariffVersion === 'string' ? body.tariffVersion : 'unknown',
    inputs: (body.inputs && typeof body.inputs === 'object'
      ? (body.inputs as Record<string, unknown>)
      : {}),
    bindings: (body.bindings && typeof body.bindings === 'object'
      ? (body.bindings as Record<string, unknown>)
      : {}),
    results: (body.results && typeof body.results === 'object'
      ? (body.results as Record<string, unknown>)
      : {}),
  });

  if (!calc) {
    return NextResponse.json({ ok: false, error: 'Товар не найден.' }, { status: 404 });
  }
  return NextResponse.json({ ok: true, calculation: calc });
}
