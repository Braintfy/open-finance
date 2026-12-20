// PURPOSE: Shared public status fields for Ozon health and formula sources.
import type { OzonDataHealthResponse } from './data-health';

type Account = OzonDataHealthResponse['accounts'][number];

export function sellerState(a: Account) {
  if (a.status !== 'active') return a.status === 'disabled' ? 'Отключён' : 'Ошибка магазина';
  if (!a.lastSyncStatus) return 'Нет синхронизации';
  if (!a.hasSellerStage) return 'Нет этапа Seller';
  if (a.lastSyncStatus === 'error') return 'Ошибка загрузки';
  if (a.lastSyncStatus === 'partial') return 'Частичная загрузка';
  if (!a.lastSyncAt) return 'Нет даты загрузки';
  if (a.sellerStale) return 'Устарело';
  if (a.lastSyncStatus !== 'success') return 'Нет подтверждения';
  return a.sellerOk ? 'Успешно' : 'Есть предупреждения';
}

export function perfState(a: Account) {
  if (!a.perfConnected) return 'Не подключён';
  if (a.status !== 'active') return 'Магазин неактивен';
  if (a.perfStatus === 'error') return 'Ошибка загрузки';
  if (!a.perfLastSyncAt) return 'Нет синхронизации';
  if (a.perfStale) return 'Устарело';
  if (a.perfStatus !== 'active') return 'Нет подтверждения';
  return a.perfOk ? 'Успешно' : 'Есть предупреждения';
}

// A cached pre-upgrade response cannot establish document coverage.
export function healthComplete(a: Account) {
  return a.realization ? a.complete && a.realization.complete : null;
}

export const healthLabels = 'value=Синхронизация и отчёты без пропусков,sellerOk=Seller API подтверждён,perfOk=Performance API подтверждён,' +
      'perfConnected=Performance API подключён,perfStatus=Статус Performance,' +
      'sellerLastSyncStatus=Статус загрузки,sellerErrorMessage=Проблема Seller API,' +
      'perfErrorMessage=Проблема Performance API,stale=Нет свежих данных за 24 ч,' +
      'sellerHoursSinceSync=Часов с загрузки Seller';

export function healthValues(accounts: Account[]) {
  const all = (fn: (a: Account) => boolean) => accounts.length ? Number(accounts.every(fn)) : null;
  const status = (fn: (a: Account) => string) => [...new Set(accounts.map(fn))].join(', ') || null;
  const issues = (fn: (a: Account) => string) => [...new Set(accounts.map(fn).filter(Boolean))].join(', ') || null;
  return {
    value: accounts.every((a) => !!a.realization) ? all((a) => healthComplete(a) === true) : null,
    sellerOk: all((a) => a.sellerOk), perfOk: all((a) => a.perfOk),
    perfConnected: all((a) => a.perfConnected),
    sellerHoursSinceSync: accounts.length && accounts.every((a) => a.sellerHours !== null)
      ? Math.max(...accounts.map((a) => a.sellerHours!)) : null,
    stale: accounts.length ? Number(accounts.some((a) => a.sellerStale || a.perfStale || a.stockStale)) : null,
    sellerLastSyncStatus: status((a) => a.lastSyncStatus ?? 'нет статуса'),
    perfStatus: status((a) => a.perfStatus ?? 'нет статуса'),
    sellerErrorMessage: issues((a) => a.sellerOk ? '' : sellerState(a)),
    perfErrorMessage: issues((a) => a.perfOk ? '' : perfState(a)),
  };
}
