// PURPOSE: Админ-панель платформы (super_admin/admin доступ через middleware)
import { auth } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { db } from '@/lib/db/client';
import { users } from '@/lib/db/schema/users';
import { tenants } from '@/lib/db/schema/tenants';
import { sql } from 'drizzle-orm';

export default async function AdminPage() {
  const session = await auth();
  if (!session?.userId) redirect('/login');
  if (session.globalRole !== 'admin' && session.globalRole !== 'super_admin') redirect('/app/dashboard');

  const [usersCount] = await db.select({ count: sql<number>`count(*)::int` }).from(users);
  const [tenantsCount] = await db.select({ count: sql<number>`count(*)::int` }).from(tenants);

  return (
    <div className="mx-auto max-w-5xl">
      <h1 className="mb-2 text-2xl font-semibold text-foreground">Панель администратора</h1>
      <p className="mb-8 text-muted-foreground">Глобальные настройки и управление платформой</p>

      <div className="grid gap-4 sm:grid-cols-2">
        <Stat label="Пользователей" value={usersCount?.count ?? 0} />
        <Stat label="Организаций" value={tenantsCount?.count ?? 0} />
      </div>

      <div className="mt-8 grid gap-4 md:grid-cols-2">
        <Section title="Пользователи и доступ" links={[
          { href: '/app/admin/deletion-requests', label: 'Заявки на удаление аккаунтов (152-ФЗ)' },
        ]} />
        <Section title="AI и инфраструктура" links={[
          { href: '/app/admin/ai/local-models', label: 'Локальные модели (Ollama) — менеджер' },
          { href: '/app/admin/ai/local-models?tab=providers', label: 'Внешние провайдеры и диагностика' },
          { href: '/app/admin/ai/system-prompt', label: 'System prompt (общий)' },
        ]} />
        <Section title="Мониторинг" links={[
          { href: '/api/health', label: 'Состояние сервера' },
        ]} />
      </div>

    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 text-3xl font-semibold text-foreground">{value}</div>
    </div>
  );
}

function Section({ title, links }: { title: string; links: Array<{ href: string; label: string }> }) {
  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="mb-3 font-medium text-foreground">{title}</div>
      <ul className="space-y-1.5 text-sm">
        {links.map((l) => (
          <li key={l.href}>
            <a href={l.href} className="text-muted-foreground hover:text-foreground hover:underline">
              {l.label}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
