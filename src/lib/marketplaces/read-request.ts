// PURPOSE: Accept only intentional same-origin reader commands. Seller and tenant IDs stay server-side.
import { z } from 'zod';
import { ReadIssue } from './read-policy';
import { limitedJson } from './read-probe';

const common = {
  provider: z.enum(['wb', 'yandex']),
  scope: z.string().regex(/^[a-f0-9]{32}$/),
};
const bound = { ...common, id: z.string().uuid(), revision: z.string().uuid() };
const token = z.string().trim().min(1).max(16_384);
const command = z.discriminatedUnion('action', [
  z.object({ ...common, action: z.literal('connect'), token }).strict(),
  z.object({ ...bound, action: z.literal('replace'), token }).strict(),
  z.object({ ...bound, action: z.literal('verify') }).strict(),
  z.object({ ...bound, action: z.literal('disconnect'), confirmed: z.literal(true) }).strict(),
]);
export type ReadCommand = z.infer<typeof command>;

export async function readCommand(req: Request) {
  const url = new URL(req.url);
  const origin = req.headers.get('origin');
  const site = req.headers.get('sec-fetch-site');
  const host = req.headers.get('host') || url.host;
  if (
    req.method !== 'POST' ||
    req.headers.get('x-market-reader') !== '1' ||
    (site && site !== 'same-origin') ||
    !origin ||
    (origin !== 'https://' + host &&
      !(origin === 'http://' + host && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)))
  ) {
    throw new ReadIssue('Откройте настройки подключений в Open Finance по HTTPS.', 403);
  }

  try {
    if (
      url.search ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers.get('content-type') ?? '')
    ) {
      throw new Error();
    }
    return command.parse(await limitedJson(req, 18 * 1024));
  } catch {
    throw new ReadIssue('Проверьте выбранное подключение и поля формы.');
  }
}
