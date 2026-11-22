// PURPOSE: Health check для мониторинга и деплой-скриптов (deploy/macos/deploy.sh):
// версия сборки и живость базы. Публичный (PUBLIC_PATHS в middleware), поэтому
// наружу — только ok/error, без текста ошибок и деталей подключения.
import { NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { APP_VERSION } from '@/lib/version';

export const dynamic = 'force-dynamic';

const DB_TIMEOUT_MS = 3000;

async function pingDb(): Promise<boolean> {
  try {
    await Promise.race([
      db.execute(sql`select 1`),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), DB_TIMEOUT_MS)),
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function GET() {
  const dbOk = await pingDb();
  return NextResponse.json(
    {
      status: dbOk ? 'ok' : 'degraded',
      service: 'open-finance',
      version: APP_VERSION,
      db: dbOk ? 'ok' : 'error',
      timestamp: new Date().toISOString(),
    },
    { status: dbOk ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  );
}
