// PURPOSE: One client-side refresh signal after cashflow writes; values stay scoped in each consumer.
'use client';

import { useSyncExternalStore } from 'react';

let revision = 0;
const listeners = new Set<() => void>();

export function emitCashflowChanged() {
  revision++;
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useCashflowRevision() {
  return useSyncExternalStore(subscribe, () => revision, () => 0);
}
