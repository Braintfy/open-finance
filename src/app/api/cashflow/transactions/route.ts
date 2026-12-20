// PURPOSE: GET/POST /api/cashflow/transactions — список и создание транзакций
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { and, eq, exists, inArray } from 'drizzle-orm';
import { requireTenantRoute } from '@/lib/auth/guards';
import { memberships } from '@/lib/db/schema/users';
import { transactionInput, transactionQuery } from '@/lib/cashflow/transaction-input';
import { db } from '@/lib/db/client';
import { transactions } from '@/lib/db/schema/transactions';
import {
  listTransactionsWithCategory,
  ensureDefaultCategories,
  validCashCategory,
} from '@/lib/cashflow/queries';

function managerMembership(tenantId: string, userId: string) {
  return db.select({ id: memberships.id }).from(memberships).where(and(
    eq(memberships.tenantId, tenantId),
    eq(memberships.userId, userId),
    inArray(memberships.role, ['owner', 'admin']),
  )).limit(1);
}

export async function GET(req: Request) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const session = auth.ctx;
  const filters = transactionQuery(new URL(req.url).searchParams);
  if (!filters) return NextResponse.json({ ok: false, error: 'Проверьте фильтры операций.' }, { status: 400 });

  const [items, managers] = await Promise.all([
    listTransactionsWithCategory({ tenantId: session.tenantId, ...filters }),
    managerMembership(session.tenantId, session.userId),
  ]);

  // next cursor = last item's (occurredAt, id) if we hit the limit
  const last = items[items.length - 1];
  const nextCursor =
    items.length >= (filters.limit ?? 100) && last
      ? { occurredAt: last.occurredAt.toISOString(), id: last.id }
      : null;

  return NextResponse.json(
    { ok: true, items, nextCursor, canClearAll: managers.length > 0 },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}

export async function POST(req: Request) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const session = auth.ctx;
  let parsed: z.infer<typeof transactionInput>;
  try {
    parsed = transactionInput.parse(await req.json());
  } catch (e) {
    const msg = e instanceof z.ZodError ? e.issues[0]?.message : 'Некорректный запрос';
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }

  // Авто-создание дефолтных категорий при первой транзакции
  if (parsed.categoryId && !await validCashCategory(session.tenantId, parsed.categoryId, parsed.type)) {
    return NextResponse.json({ ok: false, error: 'Проверьте категорию операции.' }, { status: 400 });
  }
  await ensureDefaultCategories(session.tenantId);

  const [tx] = await db
    .insert(transactions)
    .values({
      tenantId: session.tenantId,
      amount: parsed.amount,
      type: parsed.type,
      description: parsed.description ?? null,
      counterparty: parsed.counterparty ?? null,
      categoryId: parsed.categoryId ?? null,
      source: parsed.source,
      occurredAt: new Date(parsed.occurredAt),
    })
    .returning();

  return NextResponse.json({ ok: true, transaction: tx });
}

// DELETE /api/cashflow/transactions?confirm=true — удалить все транзакции текущего tenant
export async function DELETE(req: Request) {
  const authResult = await requireTenantRoute();
  if (!authResult.ok) return authResult.response;
  const { tenantId, userId } = authResult.ctx;
  const url = new URL(req.url);
  if (url.searchParams.get('confirm') !== 'true') {
    return NextResponse.json(
      { ok: false, error: 'Передайте ?confirm=true для подтверждения массового удаления' },
      { status: 400 }
    );
  }
  if (!(await managerMembership(tenantId, userId)).length) {
    return NextResponse.json({ ok: false, error: 'Очистить историю может только владелец или администратор организации.' }, { status: 403 });
  }
  const result = await db.delete(transactions)
    .where(and(eq(transactions.tenantId, tenantId), exists(managerMembership(tenantId, userId))));
  return NextResponse.json({ ok: true, deleted: result.count });
}
