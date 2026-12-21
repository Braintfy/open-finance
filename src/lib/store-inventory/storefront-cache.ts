// PURPOSE: Keep a single bounded projection of public SKUs in the pinned site's existing private directory.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { siteDirectory, siteTenant } from './pin';
import { SITE } from './snapshot';
import { storefrontSchema, type Storefront } from './storefront';

const maxBytes = 2 * 1024 * 1024;
const target = join(siteDirectory, 'storefront.json');
const noFollow = constants.O_NOFOLLOW ?? 0;
const tag = (tenant: string) => createHash('sha256').update(JSON.stringify([SITE, tenant])).digest('hex');

export async function readStorefront(tenant: string): Promise<Storefront | null> {
  if (await siteTenant() !== tenant) return null;
  try {
    const f = await open(target, constants.O_RDONLY | noFollow);
    try {
      const st = await f.stat();
      if (!st.isFile() || st.size > maxBytes || st.nlink !== 1 ||
        (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) return null;
      const data = storefrontSchema.parse(JSON.parse(await f.readFile('utf8')));
      if (data.scope !== tag(tenant) || Date.parse(data.checkedAt) > Date.now() + 60_000) return null;
      return data;
    } finally { await f.close(); }
  } catch { return null; }
}

// Call under the source row lock. The timestamp is the request start, not the end of a possibly slow read.
export async function saveStorefront(tenant: string, products: Storefront['products'], started: Date) {
  const body = JSON.stringify(storefrontSchema.parse({
    schema: 1, scope: tag(tenant), products, checkedAt: started.toISOString(),
  }));
  if (Buffer.byteLength(body) > maxBytes || await siteTenant() !== tenant) throw new Error('Invalid site scope');
  // Only one pinned tenant, one writer at a time. Never truncate the last successful projection.
  const temp = target + '.tmp';
  const f = await open(temp, constants.O_WRONLY | constants.O_CREAT | noFollow, 0o600);
  try {
    const st = await f.stat();
    if (!st.isFile() || st.nlink !== 1 || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077))))
      throw new Error('Invalid cache path');
    await f.truncate(0);
    await f.writeFile(body);
    await f.sync();
  } finally { await f.close(); }
  await rename(temp, target);
}
