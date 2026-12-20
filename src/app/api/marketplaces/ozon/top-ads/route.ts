// PURPOSE: Serve the tenant's Ozon Performance top-ads for a bounded Moscow period.
import type { NextRequest } from 'next/server';
import type { AdReport } from '@/lib/marketplaces/ozon/ads-analytics';
import { adResponse } from '@/lib/marketplaces/ozon/ads-queries';

export const runtime = 'nodejs';

export type OzonTopAdsResponse = AdReport<'top-ads'>;

export function GET(req: NextRequest) {
  return adResponse('top-ads', req);
}
