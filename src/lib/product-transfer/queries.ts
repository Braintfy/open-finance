// PURPOSE: Tenant-scoped drafts, concurrency control and a recoverable ledger. Never hold a DB lock during WB HTTP.
import { and, count, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { memberships } from '@/lib/db/schema/users';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import {
  productTransfers as ledger,
  transferDrafts as drafts,
} from '@/lib/db/schema/product-transfers';
import { articleKey } from './compare';
import {
  MAX_DRAFT_BYTES,
  MAX_JOURNAL,
  emptyDraft,
  type DraftRecord,
  type JournalRow,
  type Receipt,
} from './model';
import { TransferError, type RevisionRef } from './validation';

export type TransferActor = { tenantId: string; userId: string };
export type PairScope = TransferActor & { ozonId: string; wbId: string };
export type DraftScope = PairScope & { workspaceId: string };

export async function canTransfer({ tenantId, userId }: TransferActor) {
  const [member] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(
      and(
        eq(memberships.tenantId, tenantId),
        eq(memberships.userId, userId),
        inArray(memberships.role, ['owner', 'admin']),
      ),
    )
    .limit(1);
  return !!member;
}

function draftFilter(s: DraftScope) {
  return and(
    eq(drafts.tenantId, s.tenantId),
    eq(drafts.userId, s.userId),
    eq(drafts.workspaceId, s.workspaceId),
    eq(drafts.ozonId, s.ozonId),
    eq(drafts.wbId, s.wbId),
  );
}
function pairFilter(s: PairScope) {
  return and(eq(ledger.tenantId, s.tenantId), eq(ledger.ozonId, s.ozonId), eq(ledger.wbId, s.wbId));
}
export function stale(): never {
  throw new TransferError(
    'Данные изменились в другой вкладке. Обновите раздел перед продолжением.',
    409,
  );
}
export async function loadDraft(s: DraftScope): Promise<DraftRecord> {
  const [row] = await db
    .select({ revision: drafts.revision, draft: drafts.draft })
    .from(drafts)
    .where(draftFilter(s))
    .limit(1);
  return row ?? { revision: 0, draft: emptyDraft() };
}
export async function saveDraft(s: DraftScope, { revision, draft }: DraftRecord) {
  if (Buffer.byteLength(JSON.stringify(draft)) > MAX_DRAFT_BYTES) {
    throw new TransferError('Черновик превышает 4 МБ. Сократите объём ручных правок.', 413);
  }
  const [saved] =
    revision === 0
      ? await db
          .insert(drafts)
          .values({
            tenantId: s.tenantId,
            userId: s.userId,
            workspaceId: s.workspaceId,
            ozonId: s.ozonId,
            wbId: s.wbId,
            draft,
          })
          .onConflictDoNothing()
          .returning({ revision: drafts.revision })
      : await db
          .update(drafts)
          .set({ draft, revision: revision + 1, updatedAt: new Date() })
          .where(and(draftFilter(s), eq(drafts.revision, revision)))
          .returning({ revision: drafts.revision });
  return saved ?? stale();
}

const selection = { id: ledger.id, receipt: ledger.receipt, revision: ledger.revision };
export async function journalPage(s: PairScope, after?: string) {
  const rows = await db
    .select(selection)
    .from(ledger)
    .where(and(pairFilter(s), after ? gt(ledger.id, after) : undefined))
    .orderBy(ledger.id)
    .limit(201);
  const next = rows.length > 200 ? rows[199].id : null;
  return { rows: rows.slice(0, 200), next };
}
export async function getTransfers(s: PairScope, refs: RevisionRef[]) {
  const rows = await db
    .select(selection)
    .from(ledger)
    .where(
      and(
        pairFilter(s),
        inArray(
          ledger.id,
          refs.map((row) => row.id),
        ),
      ),
    );
  return refs.map(
    ({ id, revision }) => rows.find((row) => row.id === id && row.revision === revision) ?? stale(),
  );
}

export async function reserve(
  s: DraftScope,
  revision: number,
  receipts: Receipt[],
  rejected: Map<string, number | undefined>,
) {
  return db.transaction(async (tx) => {
    // Serialize only this seller's short reservation. The active guard also covers another Ozon store.
    const [destination] = await tx
      .select({ id: marketplaceAccounts.id })
      .from(marketplaceAccounts)
      .where(
        and(
          eq(marketplaceAccounts.tenantId, s.tenantId),
          eq(marketplaceAccounts.id, s.wbId),
          eq(marketplaceAccounts.marketplace, 'wb'),
        ),
      )
      .for('update');
    if (!destination) stale();
    const [current] = await tx
      .select({ revision: drafts.revision })
      .from(drafts)
      .where(draftFilter(s))
      .for('update');
    if ((current?.revision ?? 0) !== revision) stale();

    const sourceIds = receipts.map((row) => row.productId);
    const vendorKeys = receipts.map((row) => articleKey(row.vendorCode));
    const codes = receipts.flatMap((row) => row.barcodes);
    const seller = and(eq(ledger.tenantId, s.tenantId), eq(ledger.wbId, s.wbId));
    const [{ n }] = await tx.select({ n: count() }).from(ledger).where(seller);
    const previous = await tx
      .select(selection)
      .from(ledger)
      .where(and(pairFilter(s), inArray(ledger.productId, sourceIds)));
    if (n + receipts.length - previous.length > MAX_JOURNAL) {
      throw new TransferError(
        'Достигнут лимит журнала магазина WB. Нужна архивация завершённых записей.',
        409,
      );
    }
    const [busy] = await tx
      .select({ id: ledger.id })
      .from(ledger)
      .where(
        and(
          seller,
          sql`${ledger.receipt}->>'status' <> 'rejected'`,
          sql`(${inArray(ledger.vendorKey, vendorKeys)} OR (${ledger.ozonId} = ${s.ozonId} AND ${inArray(ledger.productId, sourceIds)})
        OR (${ledger.receipt}->'barcodes') ?| ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb)))`,
        ),
      )
      .limit(1);
    if (busy)
      throw new TransferError(
        'Артикул, товар или баркод уже есть в журнале WB. Сначала проверьте статус.',
        409,
      );
    const result: JournalRow[] = [];
    for (const receipt of receipts) {
      const prior = previous.find((p) => p.receipt.productId === receipt.productId);
      // A declined request can only be retried after a fresh, explicit confirmation.
      if (
        prior?.revision !== rejected.get(receipt.productId) ||
        (prior && prior.receipt.status !== 'rejected')
      )
        stale();
      const vendorKey = articleKey(receipt.vendorCode);
      if (prior) {
        const events = [...prior.receipt.events, ...receipt.events].slice(-20);
        const [row] = await tx
          .update(ledger)
          .set({
            receipt: { ...receipt, events },
            vendorKey,
            revision: prior.revision + 1,
            updatedAt: new Date(),
          })
          .where(and(pairFilter(s), eq(ledger.id, prior.id), eq(ledger.revision, prior.revision)))
          .returning(selection);
        result.push(row ?? stale());
      } else {
        const [row] = await tx
          .insert(ledger)
          .values({
            tenantId: s.tenantId,
            ozonId: s.ozonId,
            wbId: s.wbId,
            productId: receipt.productId,
            vendorKey,
            receipt,
          })
          .returning(selection);
        result.push(row);
      }
    }
    return result;
  });
}

// Compare-and-swap a whole batch, in a fixed order. An old response cannot overwrite a more recent check.
export async function saveReceipts(s: PairScope, changes: JournalRow[]) {
  return db.transaction(async (tx) => {
    const result: JournalRow[] = [];
    for (const { id, revision, receipt } of [...changes].sort((a, b) => a.id.localeCompare(b.id))) {
      const [row] = await tx
        .update(ledger)
        .set({ receipt, revision: revision + 1, updatedAt: new Date() })
        .where(and(pairFilter(s), eq(ledger.id, id), eq(ledger.revision, revision)))
        .returning(selection);
      result.push(row ?? stale());
    }
    return result;
  });
}
