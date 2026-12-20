// PURPOSE: Confirm the exact warehouse, retail prices, discounts and positive initial quantities independently of catalog publication.
'use client';
import { useEffect, useState } from 'react';
import { Warehouse as WarehouseIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { plural } from '@/lib/product-transfer/compare';
import type { AccountPair, JournalRow, StockCheck, Warehouse } from '@/lib/product-transfer/model';
import { errorText, refOf, request } from './data';
import { Cancel, Modal, Notice, Select, rubles } from './ui';

type Inspection = { warehouse: Warehouse; checks: StockCheck[] };
const valid = (n: string | undefined) => !!n && /^[1-9]\d{0,5}$/.test(n) && Number(n) <= 100000;

export function Inventory({
  rows,
  pair,
  store,
  close,
  done,
}: {
  rows: JournalRow[];
  pair: AccountPair;
  store: string;
  close: () => void;
  done: (rows?: JournalRow[]) => void;
}) {
  const [options, setOptions] = useState<Warehouse[]>([]);
  const [warehouse, setWarehouse] = useState('');
  const [inspection, setInspection] = useState<Inspection>();
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [all, setAll] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState('Получаем склады…');
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    request<Warehouse[]>({ action: 'warehouses', ...pair }, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setOptions(list);
        if (!list.length)
          setError('Нет доступных складов продавца FBS. Проверьте склады в кабинете WB.');
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorText(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy('');
      });
    return () => controller.abort();
  }, [pair]);
  function changeWarehouse(value: string) {
    setWarehouse(value);
    setInspection(undefined);
    setConfirmed(false);
    setError('');
    setAll('');
    setAmounts({});
  }
  async function inspect() {
    setBusy('Проверяем карточки, цены и остатки…');
    setError('');
    setConfirmed(false);
    try {
      setInspection(
        await request<Inspection>({
          action: 'checkStock',
          ...pair,
          rows: rows.map(refOf),
          warehouseId: Number(warehouse),
        }),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  }
  const available = inspection?.checks.filter((c) => c.actual === 0) ?? [];
  const validRows = available.filter((c) => valid(amounts[c.id]));
  const invalid = available.some((c) => !!amounts[c.id] && !valid(amounts[c.id]));
  const units = validRows.reduce((n, c) => n + Number(amounts[c.id]), 0);
  const allow =
    !!inspection && validRows.length > 0 && !invalid && confirmed && !busy && !uncertain;
  async function send() {
    if (!allow || !inspection) return;
    setBusy('Передаём остатки и проверяем ответ…');
    setError('');
    try {
      const result = await request<JournalRow[]>({
        action: 'stock',
        ...pair,
        confirmed: true,
        warehouseId: inspection.warehouse.id,
        rows: validRows.map((check) => ({
          ...refOf(rows.find((r) => r.id === check.id)!),
          ...check,
          currency: 'RUB',
          amount: Number(amounts[check.id]),
        })),
      });
      done(result);
    } catch (e) {
      setUncertain(true);
      setError(errorText(e) + ' Сначала обновите журнал и проверьте остатки в WB.');
    } finally {
      setBusy('');
    }
  }
  const dismiss = () => (uncertain ? done() : close());
  return (
    <Modal
      title="Начальные остатки FBS"
      description={
        'Wildberries · ' +
        store +
        '. Для сверки нужны «Маркетплейс» и «Цены и скидки». Данные Ozon не меняются.'
      }
      close={dismiss}
      busy={!!busy}
      footer={
        <>
          <Cancel close={dismiss} disabled={!!busy} />
          {!inspection ? (
            <Button className="ot-primary" disabled={!warehouse || !!busy} onClick={inspect}>
              {busy || 'Проверить цены и остатки'}
            </Button>
          ) : (
            <Button className="ot-go" onClick={send} disabled={!allow}>
              <WarehouseIcon />
              {busy || 'Передать · ' + units + ' шт.'}
            </Button>
          )}
        </>
      }
    >
      <div className="ot-text space-y-4">
        <div className="space-y-1.5">
          <div className="font-medium">Склад продавца</div>
          <Select
            label="Склад продавца"
            disabled={!!busy || uncertain}
            value={warehouse}
            onChange={changeWarehouse}
            placeholder="Выберите склад FBS"
            options={options.map((w) => ({ label: w.name + ' · № ' + w.id, value: String(w.id) }))}
          />
        </div>
        {!inspection && (
          <p className="text-muted-foreground">
            Выбрано · {plural(rows.length)}. Изменить можно только пустые позиции. Товары с
            ненулевым остатком пропустим.
          </p>
        )}
        {inspection && (
          <>
            <Notice>
              После передачи остатков товар может поступить в продажу. Проверьте цены и скидки WB.
              Пустые строки пропустим.
            </Notice>
            {available.length > 1 && (
              <div className="flex flex-wrap gap-2">
                <input
                  className="ot-input min-w-0 flex-1"
                  aria-label="Общее количество на товар"
                  placeholder="Штук на каждый товар"
                  inputMode="numeric"
                  maxLength={6}
                  value={all}
                  disabled={!!busy || uncertain}
                  onChange={(e) => setAll(e.target.value)}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!valid(all) || !!busy || uncertain}
                  onClick={() => {
                    setConfirmed(false);
                    setAmounts(Object.fromEntries(available.map((c) => [c.id, all])));
                  }}
                >
                  Заполнить все
                </Button>
              </div>
            )}
            <div className="divide-y rounded-xl border">
              {rows.map(({ id, receipt: r }) => {
                const check = inspection.checks.find((c) => c.id === id);
                if (!check) return null;
                return (
                  <div key={id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                    <div className="min-w-0 flex-[1_1_185px]">
                      <b>{r.vendorCode}</b> · WB № {r.nmId}
                      <div>
                        {rubles(check.price)} · Скидка {check.discount}% · Клуб {check.clubDiscount}
                        %
                      </div>
                      {check.price !== r.price && (
                        <span className="ot-pill ot-warning">При создании · {rubles(r.price)}</span>
                      )}
                      {check.missing ? (
                        <div className="text-xs text-[var(--ot-warn)]">
                          WB не вернул позицию. Сначала убедитесь в кабинете WB, что остаток на
                          складе нулевой.
                        </div>
                      ) : (
                        <div className="text-xs text-muted-foreground">
                          На складе · {check.actual} шт.
                        </div>
                      )}
                    </div>
                    {check.actual === 0 ? (
                      <input
                        className="ot-input w-24"
                        inputMode="numeric"
                        aria-label={'Остаток ' + r.vendorCode}
                        maxLength={6}
                        placeholder="Шт."
                        disabled={!!busy || uncertain}
                        value={amounts[id] ?? ''}
                        aria-invalid={!!amounts[id] && !valid(amounts[id])}
                        onChange={(e) => {
                          setConfirmed(false);
                          setAmounts({ ...amounts, [id]: e.target.value.trim() });
                        }}
                      />
                    ) : (
                      <span className="ot-pill ot-muted">Без изменений</span>
                    )}
                  </div>
                );
              })}
            </div>
            {invalid && (
              <Notice>Введите целое количество от 1 до 100 000 или оставьте поле пустым.</Notice>
            )}
            {!!validRows.length && (
              <label className="flex cursor-pointer items-start gap-2 font-medium">
                <input
                  className="ot-tick mt-0.5"
                  type="checkbox"
                  checked={confirmed}
                  disabled={!!busy || uncertain || invalid}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                Подтверждаю цены и наличие на складе «{inspection.warehouse.name}» ·{' '}
                {plural(validRows.length)}, всего {units} шт.
              </label>
            )}
          </>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </Modal>
  );
}
