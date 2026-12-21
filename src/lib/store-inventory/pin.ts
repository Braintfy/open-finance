// PURPOSE: Only an operator on the server can assign the private Restoremind feed to an organization.
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { SITE } from './snapshot';

const home = join(homedir(), '.openfinance-sites');
export const siteDirectory = join(home, SITE);
const pin = z.object({ site: z.literal(SITE), tenantId: z.string().uuid() }).strict();

export async function privatePath(file: string, dir = false) {
  const st = await lstat(file);
  if (!(dir ? st.isDirectory() : st.isFile() && st.size > 0 && st.size <= 8192 && st.nlink === 1) ||
    (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) {
    throw new Error('Invalid stock configuration');
  }
  return file;
}

export async function siteTenant(): Promise<string | null> {
  try {
    await privatePath(home, true);
    await privatePath(siteDirectory, true);
    const file = await privatePath(join(siteDirectory, 'tenant.json'));
    return pin.parse(JSON.parse(await readFile(file, 'utf8'))).tenantId;
  } catch {
    return null;
  }
}
