// PURPOSE: Reconcile fees, buyer payments and quantities with independent Seller balance and shipment reports.
import { isDeliveryOnly, saleDirection, type SaleLine } from '@/lib/metrics/ozon-sales';
import { parseAmountKopecks, parseIntId } from './accruals-map';
import { compareDocumentBalance, sumMoney, type FinanceBalance } from './finance-balance';
import { emptyDocumentTotals, type DocumentTotals } from './realization-csv';

// One accrual type can map to several balance items (for example packaging or intake).
// Unknown codes remain visible and prevent a verified status even if their net is zero.
const SERVICES: [string | string[], string, string][] = [
  ['Logistic', 'logistics', 'Логистика'],
  ['ReturnFlowLogistic', 'reverse_logistics', 'Обратная логистика'],
  ['LastMileCourier', 'courier_client_reinvoice', 'Доставка до покупателя'],
  ['Drop-Off', 'drop_off_processing', 'Приёмка отправлений Ozon'],
  ['Drop-Off Agent', 'drop_off_processing_by_partners', 'Приёмка отправлений партнёром'],
  ['DeliveryToHandoverPlaceByOzon', 'delivery_to_handover_place_by_ozon', 'Доставка до места выдачи'],
  ['PickUpPointReturnAcceptance', 'partner_returns_cancellations_processing', 'Приём возвратов в ПВЗ'],
  ['Acquiring', 'acquiring', 'Эквайринг'],
  ['TemporaryPlacementsAgent', 'temporary_placement_agent', 'Временное размещение'],
  ['PackingFee', 'packing_by_agents', 'Упаковка партнёром'],
  ['PackageCost', 'packing_package', 'Упаковочные материалы'],
  ['Disposal', 'product_disposal', 'Утилизация'],
  ['Promotion', 'promotion_with_cost_per_order', 'Продвижение за заказ'],
  ['PayPerClick', 'pay_per_click', 'Продвижение за клик'],
  ['CrossDock', 'cross_docking', 'Кросс-докинг'],
  ['DefectFineShipmentDelayRate', 'defect_fine_shipment_delay_rated', 'Штраф за задержку отгрузки'],
  ['CustomerChatPoints', 'customer_chat_points', 'Баллы в чате с покупателем'],
  ['PenaltyFeeShipmentTimeExceeded', 'penalty_fee_shipment_time_exceeded', 'Превышение срока отгрузки'],
  ['DefectFineErrors', 'defect_fine_errors', 'Штраф за ошибки'],
  ['AcceleratedReviewCollection', 'accelerated_review_collection', 'Ускоренный сбор отзывов'],
  ['SupplyInbound', 'booking_space_and_staff_for_partial_shipment goods_processing_in_shipment goods_shelf_life_processing processing_of_identified_surpluses_in_shipment defect_processing', 'Приёмка и обработка поставок'],
  ['ItemPacking', 'item_packing', 'Дополнительная упаковка'],
  ['Placements', 'product_placement_in_ozon_warehouses', 'Размещение на складе Ozon'],
  ['ItemCompensation', 'loss_due_to_ozon_in_logistics decompensation_and_return_to_warehouse', 'Компенсации и их отмена'],
  [['SellerReturns', 'SellerReturnDelivery'], 'ozon_warehouse_pickup_assortment seller_return_delivery', 'Возврат товара продавцу'],
  ['DefectFineComplaint', 'defect_fine_complaint', 'Штраф за жалобы'],
  ['PremiumMailingCommission', 'seller_bonuses_mailing', 'Рассылка бонусов'],
  ['StockInsurance', 'stock_insurance', 'Страхование остатков'],
  ['PremiumSubscription', 'premium_subscription premium_plus_subscription', 'Подписка Premium'],
  ['AnalyticsPremium', 'analytics_premium', 'Аналитика Premium'],
  ['AnalyticsPlus', 'analytics_plus', 'Аналитика Plus'],
  ['CourierDeliveryReinvoice', 'courier_delivery_reinvoice', 'Услуги курьерской доставки'],
  ['CourierDeliveryReinvoiceReturn', 'courier_delivery_reinvoice_return', 'Курьерская доставка возврата'],
  ['CargoCourierDeliveryReinvoice', 'cargo_courier_delivery_reinvoice', 'Грузовая доставка'],
  ['ServiceDiscount', 'service_discount', 'Скидка на услуги Ozon'],
  ['', 'offsets ozon_tech_offsets', 'Взаимозачёт Ozon и Ozon Технологий'],
];
export type FeeEntry = { code: string; debit: number; credit: number; count: number };
export function reconcileServices(entries: FeeEntry[], balance: FinanceBalance | null) {
  // "Drop-Off" and "Drop-Off Agent" are different fees. Group only explicit aliases.
  const codes = new Set(entries.map((x) => x.code));
  const names = new Set(balance?.services.map((x) => x.name));
  const groups = SERVICES.map(([raw, api, label]) => {
    const aliases = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const items = api.split(' ');
    for (const alias of aliases) codes.delete(alias);
    for (const item of items) names.delete(item);
    return { aliases, items, label, known: true };
  });
  for (const code of codes) groups.push({ aliases: [code], items: [], label: code || 'Без кода', known: false });
  for (const name of names) groups.push({ aliases: [], items: [name], label: name, known: false });
  return groups.flatMap(({ aliases, items, label, known }) => {
    const parts = entries.filter((v) => aliases.includes(v.code));
    const check = balance?.services.filter((v) => items.includes(v.name)) ?? [];
    if (!parts.length && !check.length) return [];
    const debit = sumMoney(parts.map((v) => v.debit));
    const credit = sumMoney(parts.map((v) => v.credit));
    const net = debit + credit;
    const expected = balance ? sumMoney(check.map((v) => v.amount)) : null;
    return [{
      code: (aliases.length ? aliases : items).join(' '), label, known, debit, credit, net, expected, count: sumMoney(parts.map((v) => v.count)),
      gap: expected === null ? null : net - expected,
      checked: known && net === expected && check.length > 0 && (parts.length > 0 || !aliases.length),
      components: check,
    }];
  }).sort((a, b) => a.net - b.net);
}

export type AccrualSale = SaleLine & {
  sale: string; bonus: string; partners: string; fee: string; saleCommission?: string | null;
};
// Fees, points and partner funding are signed independently for both directions.
function zero() {
  return {
    paid: 0, refunds: 0, sold: 0, returned: 0, salesFee: 0, returnFee: 0,
    salesBonus: 0, returnBonus: 0, salesPartners: 0, returnPartners: 0,
  };
}
type Ledger = ReturnType<typeof zero>;
const ledgerFields = Object.keys(zero()) as (keyof Ledger)[];
export type PostingCheck = { posting: string; sku: string } & Ledger;
type Movement = { sales: DocumentTotals; returns: DocumentTotals };

export function checkPostingLedger(
  rows: AccrualSale[], postings: PostingCheck[], printed: Movement | null, balance: FinanceBalance | null,
) {
  const controls = new Map<string, Ledger>();
  function bucket(posting: string, sku: string) {
    const key = JSON.stringify([posting, sku]);
    const control = controls.get(key) ?? zero();
    controls.set(key, control);
    return control;
  }
  const actual = { sales: emptyDocumentTotals(), returns: emptyDocumentTotals() };
  let invalid = 0;
  let reversed = 0;
  let reversedUnits = 0;
  let discounts = 0;
  let discountCount = 0;
  let cancelledDiscount = 0;
  for (const x of rows) {
    if (isDeliveryOnly(x)) continue;
    const paid = parseAmountKopecks(x.amount);
    const direction = paid === null ? null : saleDirection(x, paid);
    const quantity = parseIntId(x.quantity, 1);
    const fee = parseAmountKopecks(x.fee);
    const sale = parseAmountKopecks(x.sale);
    const bonus = parseAmountKopecks(x.bonus);
    const partners = parseAmountKopecks(x.partners);
    if (x.commissionMissing || x.currency !== 'RUB' || !x.sku || !x.posting || paid === null ||
        direction === null || quantity === null ||
        fee === null || sale === null || bonus === null || partners === null ||
        (sale !== paid + partners && sale !== paid + partners + bonus)) {
      invalid++;
      continue;
    }
    const points = sale - paid - partners;
    // Same rule as separateBonusKopecks in accruals-map and the SQL subtotal:
    // with a legacy sale_commission there is no evidence of a separate discount.
    if (x.saleCommission == null && points === 0 && bonus !== 0) {
      discounts += bonus;
      discountCount++;
      if (bonus < 0) cancelledDiscount += bonus;
    }
    const side = direction === 'return' ? actual.returns : actual.sales;
    const qty = direction === 'sale' ? quantity : -quantity;
    if (direction === 'reversal') {
      reversed -= paid;
      reversedUnits += quantity;
    }
    side.units += qty;
    side.paid += paid;
    side.fee += fee;
    side.bonus += points;
    side.partners += partners;
    side.net += sale + fee;
    const key = bucket(x.posting, x.sku);
    if (direction === 'return') {
      key.refunds -= paid;
      key.returned += quantity;
      key.returnFee += fee;
      key.returnBonus += points;
      key.returnPartners += partners;
    } else {
      key.paid += paid;
      key.sold += qty;
      key.salesFee += fee;
      key.salesBonus += points;
      key.salesPartners += partners;
    }
  }
  for (const p of postings) {
    if (!p.posting || !p.sku || ledgerFields.some((f) => !/^-?\d+$/.test(String(p[f])) ||
        !Number.isSafeInteger(Number(p[f])))) { invalid++; continue; }
    const key = bucket(p.posting, p.sku);
    for (const field of ledgerFields) key[field] -= Number(p[field]);
  }
  const mismatches = [...controls.values()].filter((v) => Object.values(v).some((n) => n !== 0)).length;
  const sides = ['sales', 'returns'] as const;
  const fields = Object.keys(actual.sales) as (keyof DocumentTotals)[];
  const printOk = !!printed && sides.every((side) => fields.every((f) => actual[side][f] === printed[side][f]));
  const balanceOk = !!balance && !compareDocumentBalance(actual, balance).length;
  const discount = { code: 'ServiceDiscount', debit: cancelledDiscount, credit: discounts - cancelledDiscount, count: discountCount };
  return { ...actual, reversed, reversedUnits, invalid, printOk, balanceOk, discount, keys: controls.size,
    mismatches: printed ? mismatches : null, ok: !!postings.length && invalid === 0 && !mismatches && printOk && balanceOk };
}
