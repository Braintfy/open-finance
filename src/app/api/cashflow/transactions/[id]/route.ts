// PURPOSE: PATCH/DELETE /api/cashflow/transactions/:id — редактирование и удаление
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { requireTenantRoute } from '@/lib/auth/guards';
import { validCashCategory } from '@/lib/cashflow/queries';
import { transactionUpdate } from '@/lib/cashflow/transaction-input';
import { db } from '@/lib/db/client';
import { transactions } from '@/lib/db/schema/transactions';

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const session = auth.ctx;
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'Некорректный номер операции.' }, { status: 400 });
  }
  let body: z.infer<typeof transactionUpdate>;
  try {
    body = transactionUpdate.parse(await req.json());
  } catch (e) {
    const msg = e instanceof z.ZodError ? e.issues[0]?.message : 'Invalid body';
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }

  if (body.categoryId && !await validCashCategory(session.tenantId, body.categoryId, body.type)) {
    return NextResponse.json({ ok: false, error: 'Проверьте категорию операции.' }, { status: 400 });
  }
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.amount !== undefined) updates.amount = body.amount;
  if (body.type !== undefined) updates.type = body.type;
  if (body.description !== undefined) updates.description = body.description;
  if (body.counterparty !== undefined) updates.counterparty = body.counterparty;
  if (body.categoryId !== undefined) updates.categoryId = body.categoryId;
  if (body.occurredAt !== undefined) updates.occurredAt = new Date(body.occurredAt);

  const [tx] = await db
    .update(transactions)
    .set(updates)
    .where(and(eq(transactions.id, id), eq(transactions.tenantId, session.tenantId)))
    .returning();

  if (!tx) {
    return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
  }
  return NextResponse.json({ ok: true, transaction: tx });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const session = auth.ctx;
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'Некорректный номер операции.' }, { status: 400 });
  }
  const result = await db
    .delete(transactions)
    .where(and(eq(transactions.id, id), eq(transactions.tenantId, session.tenantId)))
    .returning({ id: transactions.id });

  if (result.length === 0) {
    return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
