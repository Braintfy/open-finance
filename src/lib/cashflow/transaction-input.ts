// PURPOSE: Keep cashflow entry, inbox suggestions and the HTTP API on the same dates, currency and units.
import { z } from 'zod';
import { isIsoDate } from '@/lib/metrics/period';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';

const MAX_KOPECKS = 2_147_483_647;
const validInstant = z.string().datetime({ offset: true }).refine(s =>
  isIsoDate(s.slice(0, 10)) && Number.isFinite(Date.parse(s)));
const dayOrInstant = z.union([z.string().refine(isIsoDate), validInstant]);

export const transactionInput = z.object({
  amount: z.number().int().min(1).max(MAX_KOPECKS),
  type: z.enum(['income', 'expense']),
  description: z.string().max(2000).nullable().optional(),
  counterparty: z.string().max(200).nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  occurredAt: dayOrInstant,
  currency: z.literal('RUB').optional(),
  source: z.enum(['manual', 'ozon', 'wb', 'bank', 'inbox']).default('manual'),
}).strict();

export const transactionUpdate = transactionInput.omit({ currency: true, source: true }).partial()
  .refine(body => Object.keys(body).length > 0);

const listInput = z.object({
  type: z.enum(['income', 'expense']).optional(),
  counterparty: z.string().max(200).optional(),
  categoryName: z.string().max(100).optional(),
  source: z.string().max(50).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().min(1).max(500)).optional(),
  offset: z.string().regex(/^\d{1,7}$/).transform(Number).optional(),
  from: dayOrInstant.optional(),
  to: dayOrInstant.optional(),
  cursorAt: validInstant.optional(),
  cursorId: z.string().uuid().optional(),
}).strict();

export function transactionQuery(params: URLSearchParams) {
  const entries = Object.fromEntries(params);
  if (Object.keys(entries).length !== [...params].length) return null;
  const parsed = listInput.safeParse(entries);
  if (!parsed.success) return null;
  const { from, to, cursorAt, cursorId, ...rest } = parsed.data;
  if (!!cursorAt !== !!cursorId || (cursorAt && rest.offset) ||
      (from && to && Date.parse(from) >= Date.parse(to))) return null;
  return {
    ...rest, from: from ? new Date(from) : undefined, to: to ? new Date(to) : undefined,
    cursorOccurredAt: cursorAt ? new Date(cursorAt) : undefined, cursorId,
  };
}

export function cashKopecks(input: string) {
  const match = /^(\d{1,8}|\d{1,3}(?:[ \u00a0\u202f]\d{3}){1,2})(?:[.,](\d{1,2}))?$/.exec(input.trim());
  if (!match) return null;
  const amount = Number(match[1].replace(/\s/g, '')) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return amount > 0 && amount <= MAX_KOPECKS ? amount : null;
}

export type ReceiptDraft = { amount: number; occurredAt: string; counterparty: string; description: string };

export function receiptDraft(value: { amount?: number; date?: string; currency?: string; vendor?: string }): ReceiptDraft | null {
  const amount = value.amount;
  if (!amount || !Number.isSafeInteger(amount) || amount < 1 || amount > MAX_KOPECKS ||
      !['RUB', 'RUR', '₽', 'РУБ', 'РУБ.'].includes(value.currency?.trim().toUpperCase() ?? '')) return null;
  return {
    amount, occurredAt: isIsoDate(value.date) ? value.date : '',
    counterparty: (value.vendor ?? '').slice(0, 200), description: 'Документ из входящих',
  };
}

export function cashDay(instant?: string) {
  return moscowDateString(instant ? new Date(instant) : new Date());
}
