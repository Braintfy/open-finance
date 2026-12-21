// PURPOSE: Layout для авторизованных страниц (dashboard, modules, settings)
// B0 (перф): статическая оболочка (сайдбар-рамка + хедер + main) рендерится
// сразу после дешёвого auth() (JWT, без БД). DB-зависимая навигация
// (loadLayout('nav') + listPinnedBoards, распараллелены) стримится в <Suspense>
// → навигация больше не блокирует весь экран на каждом переходе, а контент
// страницы закрыт route-level loading.tsx.
import { Suspense } from 'react';
import { SectionLink } from '@/components/section-link';
import { redirect } from 'next/navigation';
import { ADMIN_NAV, mainNavigation } from '@/components/hub-navigation';
import { canTransfer } from '@/lib/product-transfer/queries';
import { auth } from '@/lib/auth';
import { LogoutButton } from '@/components/logout-button';
import { CommandPalette } from '@/components/command-palette';
import { loadLayout } from '@/lib/blocks/queries';
import { listPinnedBoards } from '@/lib/boards/queries';
import { listWorkspaces } from '@/lib/workspaces/queries';
import { getWorkspaceScope, getPageWorkspaceScope } from '@/lib/workspaces/active';
import { listWorkspaceTemplates } from '@/lib/blocks/default-layouts';
import { WorkspaceSwitcher } from '@/components/workspaces/workspace-switcher';
import { GlobalSyncIndicator } from '@/components/marketplaces/global-sync-indicator';
import { APP_VERSION } from '@/lib/version';
import { Skeleton } from '@/components/ui/skeleton';

type Session = NonNullable<Awaited<ReturnType<typeof auth>>>;

async function PaletteSlot({ access }: { access: Promise<boolean> }) {
  return <CommandPalette canTransfer={await access} />;
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!session) redirect('/login');

  const isAdmin = session.globalRole === 'admin' || session.globalRole === 'super_admin';
  const access = session.tenantId && session.userId
    ? canTransfer({ tenantId: session.tenantId, userId: session.userId }).catch(() => false)
    : Promise.resolve(false);

  return (
    <div className="flex min-h-screen flex-col bg-muted/30 md:flex-row">
      <aside className="z-30 flex w-full shrink-0 flex-col self-start border-b border-border/60 bg-background px-2 py-1 md:sticky md:top-0 md:h-screen md:w-56 md:overflow-y-auto md:border-b-0 md:border-r md:py-3">
        <div className="mb-4 hidden px-2 md:block">
          <div className="text-sm font-semibold tracking-tight">Open Finance</div>
          <div className="text-[10px] text-muted-foreground">v{APP_VERSION}</div>
        </div>
        <nav aria-label="Разделы" className="flex items-center overflow-x-auto whitespace-nowrap md:block md:space-y-0.5 md:overflow-visible md:whitespace-normal [&>*]:shrink-0">
          <Suspense fallback={<SidebarNavSkeleton isAdmin={isAdmin} />}>
            <SidebarNav access={access} session={session} isAdmin={isAdmin} />
          </Suspense>
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-10 shrink-0 items-center justify-between border-b border-border/60 bg-background px-4">
          <div className="flex min-w-0 items-center gap-3">
            <Suspense fallback={<Skeleton className="h-6 w-32 rounded" />}>
              <WorkspaceSwitcherSlot session={session} />
            </Suspense>
            <span className="hidden truncate text-xs text-muted-foreground sm:inline">
              {session.email}
            </span>
            <Suspense fallback={null}><PaletteSlot access={access} /></Suspense>
          </div>
          <LogoutButton />
        </header>
        <main className="min-w-0 flex-1 p-2 sm:p-4 md:p-5">{children}</main>
      </div>
      <GlobalSyncIndicator />
    </div>
  );
}

// Async-секция шапки: список кабинетов + активный (кука/users.settings).
// Стримится в <Suspense>, чтобы резолв воркспейсов не блокировал отрисовку оболочки.
async function WorkspaceSwitcherSlot({ session }: { session: Session }) {
  if (!session.tenantId || !session.userId) return null;

  const [list, scope] = await Promise.all([
    listWorkspaces({ tenantId: session.tenantId, userId: session.userId }).catch(() => []),
    getWorkspaceScope(session.tenantId, session.userId).catch(() => null),
  ]);
  if (list.length === 0 || !scope) return null;

  return (
    <WorkspaceSwitcher
      workspaces={list.map((w) => ({ id: w.id, name: w.name, isDefault: w.isDefault }))}
      activeId={scope.activeId}
      templates={listWorkspaceTemplates().map((t) => ({
        id: t.id,
        label: t.label,
        description: t.description,
      }))}
    />
  );
}

// Async-секция навигации: единственное место в оболочке, которое ходит в БД.
// Завёрнута в <Suspense> → не задерживает отрисовку рамки/хедера/контента.
async function SidebarNav({ session, isAdmin, access }: { session: Session; isAdmin: boolean; access: Promise<boolean> }) {
  let hidden = new Set<string>();
  let pinnedBoards: Array<{ id: string; name: string }> = [];

  if (session.tenantId && session.userId) {
    // 'nav' — ОБЩАЯ раскладка сайдбара: всегда default-кабинет (isSharedPageKey).
    const navScope = await getPageWorkspaceScope(
      session.tenantId,
      session.userId,
      'nav',
    ).catch(() => null);
    const [navLayout, pins] = await Promise.all([
      loadLayout({
        tenantId: session.tenantId,
        userId: session.userId,
        pageKey: 'nav',
        workspaceId: navScope?.workspaceId,
        workspaceTemplate: navScope?.template,
      }).catch(() => null),
      listPinnedBoards({ tenantId: session.tenantId, userId: session.userId }).catch(() => []),
    ]);
    if (navLayout) hidden = new Set(navLayout.hiddenSections ?? []);
    pinnedBoards = pins ?? [];
  }

  const mainNav = mainNavigation(await access).filter((i) => i.protected || !hidden.has(i.key));
  const adminNav = ADMIN_NAV.filter((i) => !hidden.has(i.key));
  const routes = [
    ...mainNav.map(item => item.href),
    ...pinnedBoards.map(b => `/app/boards/${b.id}`),
    ...(isAdmin ? adminNav.map(item => item.href) : []),
  ];
  const nested = (href: string) => routes.filter(route => route.startsWith(href + '/'));

  return (
    <>
      {mainNav.map(({ key: _k, protected: _p, ...rest }) => (
        <NavLink key={rest.href} {...rest} nested={nested(rest.href)} />
      ))}
      {pinnedBoards.length > 0 &&
        pinnedBoards.map((b) => (
          <SectionLink key={b.id} href={`/app/boards/${b.id}`} pinned>
            <span className="truncate">{b.name}</span>
          </SectionLink>
        ))}
      {isAdmin && adminNav.length > 0 && (
        <>
          <div className="px-2 pb-1 pt-4 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Админ
          </div>
          {adminNav.map(({ key: _k, protected: _p, ...rest }) => (
            <NavLink key={rest.href} {...rest} nested={nested(rest.href)} />
          ))}
        </>
      )}
    </>
  );
}

function SidebarNavSkeleton({ isAdmin }: { isAdmin: boolean }) {
  return (
    <>
      {Array.from({ length: 10 }).map((_, i) => (
        <div key={i} className="flex items-center gap-2 px-2 py-1.5">
          <Skeleton className="h-3.5 w-3.5 rounded" />
          <Skeleton className="h-3 w-24" />
        </div>
      ))}
      {isAdmin && (
        <>
          <div className="px-2 pb-1 pt-4">
            <Skeleton className="h-2.5 w-12" />
          </div>
          {Array.from({ length: ADMIN_NAV.length }).map((_, i) => (
            <div key={`admin-${i}`} className="flex items-center gap-2 px-2 py-1.5">
              <Skeleton className="h-3.5 w-3.5 rounded" />
              <Skeleton className="h-3 w-20" />
            </div>
          ))}
        </>
      )}
    </>
  );
}

function NavLink({
  href,
  label,
  icon: Icon,
  nested,
}: {
  nested: string[];
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <SectionLink href={href} nested={nested}>
      <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{label}</span>
    </SectionLink>
  );
}
