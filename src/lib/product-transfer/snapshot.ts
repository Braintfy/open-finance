// PURPOSE: Bind reviewed product data to a short-lived Ozon snapshot for this user, tenant and seller.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CatalogItem } from './model';
import type { SourceProduct } from './ozon-catalog';

const fallback = randomBytes(32);
type Scope = { tenantId: string; userId: string; ozonId: string };
const maxAge = 24 * 60 * 60 * 1000;
function sign(scope: Scope, product: SourceProduct, at: number) {
  const key = process.env.NEXTAUTH_SECRET || fallback;
  return createHmac('sha256', key)
    .update(
      JSON.stringify(['transfer.ozon.v1', scope.tenantId, scope.userId, scope.ozonId, at, product]),
    )
    .digest('base64url');
}
export function stamp(scope: Scope, product: SourceProduct, at = Date.now()): CatalogItem {
  return { product, proof: String(at) + '.' + sign(scope, product, at) };
}

export function isFresh(scope: Scope, item: CatalogItem, now = Date.now()): boolean {
  if (!/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(item.proof)) return false;
  const [time, signature] = item.proof.split('.');
  const at = Number(time);
  return (
    at <= now &&
    now - at <= maxAge &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(sign(scope, item.product, at)))
  );
}
