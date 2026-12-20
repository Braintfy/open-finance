// PURPOSE: Универсальная модалка добавить/редактировать транзакцию (используется в блоках и в обёртке страницы)
'use client';

import { useState } from 'react';
import { cashDay, cashKopecks, type ReceiptDraft } from '@/lib/cashflow/transaction-input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import type { CashflowTx } from './cashflow-data';

export function TransactionDialog({
  open,
  initial,
  draft,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** null = создание; объект = редактирование */
  initial: CashflowTx | null;
  draft?: ReceiptDraft;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isNew = initial === null;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[94dvh] max-w-md grid-cols-[minmax(0,1fr)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isNew ? 'Новая операция' : 'Редактировать операцию'}</DialogTitle>
          <DialogDescription>
            {draft ? 'Проверьте сумму, дату и тип операции из входящих. Убедитесь, что этот документ ещё не учтён.'
              : isNew ? 'Введите данные операции вручную' : 'Измените поля и сохраните'}
          </DialogDescription>
        </DialogHeader>
        {open && <Form initial={initial} draft={draft} onSaved={onSaved} onCancel={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function Form({
  initial,
  draft,
  onSaved,
  onCancel,
}: {
  initial: CashflowTx | null;
  draft?: ReceiptDraft;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [type, setType] = useState<'income' | 'expense'>(initial?.type ?? 'expense');
  const [amountStr, setAmountStr] = useState(
    initial || draft ? ((initial ?? draft)!.amount / 100).toFixed(2).replace('.', ',') : ''
  );
  const [counterparty, setCounterparty] = useState(initial?.counterparty ?? draft?.counterparty ?? '');
  const [description, setDescription] = useState(initial?.description ?? draft?.description ?? '');
  const [date, setDate] = useState(
    initial ? cashDay(initial.occurredAt) : draft?.occurredAt ?? cashDay()
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (loading) return;
    const amount = cashKopecks(amountStr);
    if (amount == null) {
      setError('Укажите сумму от 0,01 до 21 474 836,47 ₽ с точностью до копейки.');
      return;
    }
    const body = {
      amount,
      type,
      counterparty: counterparty.trim() || null,
      description: description.trim() || null,
      ...(initial && type !== initial.type ? { categoryId: null } : {}),
      ...(!initial || date !== cashDay(initial.occurredAt) ? { occurredAt: date } : {}),
      ...(draft && !initial ? { source: 'inbox' } : {}),
    };
    setLoading(true);
    try {
      const res = await fetch(initial ? `/api/cashflow/transactions/${initial.id}` : '/api/cashflow/transactions', {
        method: initial ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setError('Не удалось сохранить операцию. Проверьте сумму, дату и описание.');
        return;
      }
      onSaved();
    } catch {
      setError('Нет ответа сервера. Перед повторным вводом проверьте историю операций.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="space-y-2">
        <Label>Тип</Label>
        <div className="flex gap-2">
          <Button
            type="button"
            variant={type === 'income' ? 'default' : 'outline'}
            onClick={() => setType('income')}
            className="flex-1"
          >
            Доход
          </Button>
          <Button
            type="button"
            variant={type === 'expense' ? 'default' : 'outline'}
            onClick={() => setType('expense')}
            className="flex-1"
          >
            Расход
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-2">
          <Label htmlFor="amount">Сумма, ₽</Label>
          <Input
            id="amount"
            type="text"
            inputMode="decimal"
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
            placeholder="1000"
            required
            autoFocus
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="date">Дата</Label>
          <Input
            id="date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="counterparty">Контрагент</Label>
        <Input
          id="counterparty"
          maxLength={200}
          value={counterparty}
          onChange={(e) => setCounterparty(e.target.value)}
          placeholder="ООО «Ромашка»"
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="desc">Описание</Label>
        <Input
          id="desc"
          maxLength={2000}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Назначение / комментарий"
        />
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <DialogFooter>
        <Button type="button" variant="ghost" disabled={loading} onClick={onCancel}>
          Отмена
        </Button>
        <Button type="submit" disabled={loading}>
          {loading ? 'Сохраняем…' : initial ? 'Сохранить' : 'Создать'}
        </Button>
      </DialogFooter>
    </form>
  );
}
