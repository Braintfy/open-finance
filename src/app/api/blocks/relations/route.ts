// PURPOSE: Resolve links in accessible layouts without reading amounts or account details.
import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { sourcePages } from '@/lib/blocks/source-pages';
import { titleOf, typeMeta } from '@/lib/blocks/page-links';
import { blockOutgoingRefs } from '@/lib/blocks/relations';

export async function GET() {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const layouts = await sourcePages(tenant.ctx.tenantId, tenant.ctx.userId);
    const pages = layouts.map(({ pageKey, label, blocks }) => ({
      pageKey,
      pageLabel: label,
      blocks: blocks.map((block) => ({
        blockId: block.id,
        type: block.type,
        typeLabel: typeMeta(block.type).label,
        label: titleOf(block),
        outgoing: blockOutgoingRefs(block, pageKey),
      })),
    }));
    return NextResponse.json({ ok: true, pages }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    console.error('[api/blocks/relations] GET failed');
    return NextResponse.json({ ok: false, error: 'Не удалось загрузить связи блоков' }, { status: 500 });
  }
}
