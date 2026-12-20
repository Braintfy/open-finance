// PURPOSE: Serve the tenant's Ozon Performance campaigns for a bounded Moscow period.
import type { NextRequest } from 'next/server';
import type { AdReport } from '@/lib/marketplaces/ozon/ads-analytics';
import { adResponse } from '@/lib/marketplaces/ozon/ads-queries';

export const runtime = 'nodejs';

export type OzonCampaignsResponse = AdReport<'campaigns'>;

export function GET(req: NextRequest) {
  return adResponse('campaigns', req);
}
