// PURPOSE: Standalone migration workspace inside the existing authenticated seller hub.
import { requireTenant } from '@/lib/auth/guards';
import { listAccounts } from '@/lib/marketplaces/queries';
import { canTransfer } from '@/lib/product-transfer/queries';
import type { TransferAccount } from '@/lib/product-transfer/model';
import { getWorkspaceScope } from '@/lib/workspaces/active';
import { TransferPage } from '@/components/product-transfer/transfer-page';

export const metadata = { title: 'Перенос товаров · Ozon → Wildberries' };

export default async function ProductTransferPage() {
  const actor = await requireTenant();
  if (!(await canTransfer(actor))) {
    return (
      <section className="rounded-lg border bg-card p-6">
        <h1 className="text-lg font-semibold">Перенос товаров</h1>
        <p className="mt-1 text-muted-foreground">
          Откройте раздел под учётной записью владельца или администратора магазина.
        </p>
      </section>
    );
  }
  const [stores, scope] = await Promise.all([
    listAccounts({ tenantId: actor.tenantId }),
    getWorkspaceScope(actor.tenantId, actor.userId),
  ]);
  const accounts: TransferAccount[] = [];
  for (const { id, name, marketplace, status, clientId } of stores) {
    if (status !== 'disabled' && (marketplace === 'ozon' || marketplace === 'wb'))
      accounts.push({
        id,
        name,
        marketplace,
        sellerHint: clientId.slice(marketplace === 'wb' ? -8 : -4),
      });
  }
  return <TransferPage key={scope.activeId} workspaceId={scope.activeId} accounts={accounts} />;
}
