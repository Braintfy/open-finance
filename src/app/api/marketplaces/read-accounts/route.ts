// PURPOSE: Connect, verify, rotate or disconnect a read-only seller credential in the current tenant.
import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { changeReader } from '@/lib/marketplaces/read-accounts';
import { ReadIssue } from '@/lib/marketplaces/read-policy';
import { readCommand } from '@/lib/marketplaces/read-request';
import { rateLimit } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };

export async function POST(req: Request) {
  try {
    const session = await requireTenantRoute();
    if (!session.ok) return session.response;
    const input = await readCommand(req);
    const { tenantId, userId } = session.ctx;
    if (input.action !== 'disconnect') {
      const gate = await rateLimit({
        key: 'market-reader:' + tenantId + ':' + userId + ':' + input.provider,
        limit: 6,
        windowSec: 60,
      });
      if (!gate.ok) {
        return NextResponse.json(
          { ok: false, error: 'Слишком много проверок. Повторите через минуту.' },
          {
            status: 429,
            headers: { ...headers, 'Retry-After': String(gate.retryAfterSec) },
          },
        );
      }
    }
    const account = await changeReader(session.ctx, input);
    return NextResponse.json({ ok: true, account }, { headers });
  } catch (error) {
    const issue =
      error instanceof ReadIssue
        ? error
        : new ReadIssue(
            'Не удалось завершить проверку. Обновите страницу и проверьте подключение.',
            500,
          );
    return NextResponse.json(
      { ok: false, error: issue.message },
      { status: issue.status, headers },
    );
  }
}
