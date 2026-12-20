// PURPOSE: Gate stock controls on the active tenant's permission. Every write still checks it server-side.
'use client';

import { useEffect, useReducer, useState } from 'react';
import { stockFetch } from '@/components/stock/stock-api';

type Access = 'write' | 'read' | 'error';

// Coalesce blocks mounted together. Do not cache a completed access decision across page mounts.
const pending = new Map<string, Promise<Access>>();
function checkAccess(tenantId: string) {
  const inFlight = pending.get(tenantId);
  if (inFlight) return inFlight;
  const check = stockFetch<{ tenantId: string; canEdit: boolean }>('/api/stock/access', { cache: 'no-store' })
    .then<Access>((res) => {
      if (!res.ok || res.data?.tenantId !== tenantId || typeof res.data.canEdit !== 'boolean') return 'error';
      return res.data.canEdit ? 'write' : 'read';
    })
    .finally(() => pending.delete(tenantId));
  pending.set(tenantId, check);
  return check;
}

export function useStockAccess(tenantId: string) {
  const [revision, retry] = useReducer((n: number) => n + 1, 0);
  const [result, setResult] = useState<{ tenantId: string; revision: number; access: Access }>();
  useEffect(() => {
    if (!tenantId) return;
    let active = true;
    void checkAccess(tenantId).then((access) => {
      if (active) setResult({ tenantId, revision, access });
    });
    return () => { active = false; };
  }, [tenantId, revision]);
  const access = !tenantId ? 'read' : result?.tenantId === tenantId && result.revision === revision ? result.access : null;
  const retryAccess = access === 'error' ? (
    <button type="button" onClick={retry} className="px-3 py-1 text-left text-xs text-primary underline">
      Не удалось проверить права. Повторить
    </button>
  ) : null;
  return { canEdit: access === 'write', checking: access === null, retryAccess };
}
