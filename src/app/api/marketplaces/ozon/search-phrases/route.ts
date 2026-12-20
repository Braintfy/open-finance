// PURPOSE: Serve the tenant's Ozon Performance search-phrases for a bounded Moscow period.
import type { NextRequest } from 'next/server';
import type { AdReport } from '@/lib/marketplaces/ozon/ads-analytics';
import { adResponse } from '@/lib/marketplaces/ozon/ads-queries';

export const runtime = 'nodejs';

export type OzonSearchPhrasesResponse = AdReport<'search-phrases'>;

export function GET(req: NextRequest) {
  return adResponse('search-phrases', req);
}
