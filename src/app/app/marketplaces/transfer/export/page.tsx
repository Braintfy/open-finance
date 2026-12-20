// PURPOSE: Dedicated private Ozon archive view. WB credentials and transfer drafts are not needed.
import { requireTenant } from '@/lib/auth/guards';
import { listAccounts } from '@/lib/marketplaces/queries';
import { canTransfer } from '@/lib/product-transfer/queries';
import { ExportPage } from '@/components/ozon-export/export-page';

export const metadata = {
  title: 'Выгрузка Ozon для сайта',
  robots: { index: false, follow: false },
};

export default async function Page() {
  const ctx = await requireTenant();
  if (!(await canTransfer(ctx))) {
    return (
      <section className="rounded-xl border bg-card p-6">
        <h1 className="text-xl font-semibold">Выгрузка Ozon</h1>
        <p>Войдите как владелец или администратор магазина.</p>
      </section>
    );
  }
  const stores = await listAccounts({ tenantId: ctx.tenantId, marketplace: 'ozon' });
  const accounts = stores
    .filter((s) => s.status !== 'disabled')
    .map(({ id, name, clientId }) => ({
      id,
      name,
      sellerHint: clientId.slice(-4),
      marketplace: 'ozon' as const,
    }));
  return <ExportPage accounts={accounts} />;
}
