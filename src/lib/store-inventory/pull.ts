// PURPOSE: Single bounded last-good snapshot. Pauses and newer reads win over a late SSH response.
import { isDeepStrictEqual } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { stockSiteSources as sources } from '@/lib/db/schema/stock-sites';
import { decodeFeed, SITE, stale, type PullProblem, type SiteFeed } from './snapshot';

export async function syncSiteStock(tenantId: string, read: () => Promise<Uint8Array>) {
  const scope = and(eq(sources.tenantId, tenantId), eq(sources.site, SITE), eq(sources.enabled, true));
  const [start] = await db.select({ id: sources.id, revision: sources.revision }).from(sources).where(scope);
  if (!start) return 'disabled' as const;
  const attemptedAt = new Date();
  let feed: SiteFeed | undefined;
  let issue: PullProblem | null = 'connection';
  try {
    const data = await read();
    issue = 'invalid';
    feed = decodeFeed(data);
    issue = null;
  } catch {
    // Never store transport diagnostics, raw output or parser messages.
  }
  const where = and(scope, eq(sources.id, start.id), eq(sources.revision, start.revision));
  return db.transaction(async tx => {
    const [current] = await tx.select().from(sources).where(where).for('update');
    if (!current || (current.attemptedAt && current.attemptedAt >= attemptedAt)) return 'superseded' as const;
    if (feed && !issue) {
      const generatedAt = new Date(feed.generatedAt * 1000);
      if (stale(generatedAt) || (current.generatedAt && generatedAt < current.generatedAt)) {
        issue = 'behind';
      } else if (current.generatedAt?.getTime() === generatedAt.getTime() &&
        !isDeepStrictEqual(current.snapshot, feed)) {
        issue = 'invalid';
      } else {
        await tx.update(sources).set({ attemptedAt, fetchedAt: new Date(), generatedAt, snapshot: feed, issue: null }).where(where);
        return 'ok' as const;
      }
    }
    await tx.update(sources).set({ attemptedAt, issue }).where(where);
    return issue ?? 'invalid';
  });
}
