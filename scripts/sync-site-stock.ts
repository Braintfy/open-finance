// PURPOSE: Operator-only pull. No URL, address, tenant, command or credentials from an HTTP request.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { db } from '@/lib/db/client';
import { privatePath, siteDirectory, siteTenant } from '@/lib/store-inventory/pin';
import { syncSiteStock } from '@/lib/store-inventory/pull';
import { maxFeedBytes } from '@/lib/store-inventory/snapshot';

async function readStock() {
  const config = (name: string) => privatePath(join(siteDirectory, name));
  const host = (await readFile(await config('host'), 'utf8')).trim();
  const key = await config('identity');
  const known = await config('known_hosts');
  if (!isIPv4(host) || /[\s%]/.test(known)) throw new Error('Invalid stock source');
  const options = [
    'BatchMode=yes', 'IdentityAgent=none', 'IdentitiesOnly=yes', 'ClearAllForwardings=yes',
    'StrictHostKeyChecking=yes', 'HostKeyAlias=of-inventory-restoremind', 'UserKnownHostsFile=' + known,
    'UpdateHostKeys=no', 'GlobalKnownHostsFile=/dev/null', 'HostKeyAlgorithms=ssh-ed25519',
    'BindInterface=en0', 'ConnectTimeout=10', 'ControlPath=none', 'ForwardAgent=no',
    'PreferredAuthentications=publickey',
  ];
  const { stdout } = await promisify(execFile)('/usr/bin/ssh', [
    '-T', '-n', '-F', '/dev/null', '-i', key, ...options.flatMap(o => ['-o', o]), 'of-stock-view@' + host,
  ], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C', NODE_ENV: 'production' }, timeout: 20_000, killSignal: 'SIGKILL',
    maxBuffer: maxFeedBytes, encoding: 'buffer',
  });
  return stdout;
}

async function main() {
  const tenantId = await siteTenant();
  if (!tenantId || process.platform !== 'darwin' || process.argv.length !== 2) throw new Error();
  const state = await syncSiteStock(tenantId, async () => {
    const bytes = await readStock();
    if (await siteTenant() !== tenantId) throw new Error('Stock assignment changed');
    return bytes;
  });
  console.log('Site stock:', state);
  if (!['disabled', 'superseded', 'ok'].includes(state)) process.exitCode = 1;
}

main().catch(() => {
  console.error('Site stock unavailable');
  process.exitCode = 1;
}).finally(() => db.$client.end({ timeout: 3 }));
