// PURPOSE: Клиентский UI настроек — видимость разделов навигации
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ChevronRight, Coins, Eye, EyeOff, Plug, Save, Sparkles } from 'lucide-react';
import { ADMIN_NAV, mainNavigation, type NavItem } from '@/components/hub-navigation';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useFormatSettings } from '@/lib/format-settings';
import { DangerZone } from './danger-zone';

export function SettingsClient({
  initialHidden,
  isAdmin,
  canTransfer,
}: {
  initialHidden: string[];
  isAdmin: boolean;
  canTransfer: boolean;
}) {
  const router = useRouter();
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(initialHidden));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  function toggle(key: string, isProtected?: boolean) {
    if (isProtected) return;
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setSavedAt(null);
  }

  async function save() {
    setSaving(true);
    setFailed(false);
    setSavedAt(null);
    try {
      const res = await fetch('/api/blocks/layout/nav', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blocks: [],
          hiddenSections: Array.from(hidden),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error('save failed');
      setSavedAt(new Date().toLocaleTimeString('ru-RU'));
      router.refresh();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const isDirty =
    Array.from(hidden).sort().join(',') !== initialHidden.slice().sort().join(',');

  return (
    <div className="mx-auto max-w-[900px] space-y-4">
      <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-3">
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold tracking-tight">Настройки</h1>
          <p className="text-xs text-muted-foreground">Видимость разделов навигации</p>
        </div>
        <div className="flex gap-1.5">
          <Button size="sm" onClick={save} disabled={!isDirty || saving}>
            <Save /> {saving ? 'Сохраняем…' : 'Сохранить'}
          </Button>
        </div>
      </div>

      {failed && (
        <Alert variant="destructive">
          <AlertDescription>Не удалось сохранить настройки навигации. Попробуйте ещё раз.</AlertDescription>
        </Alert>
      )}
      {savedAt && (
        <Alert>
          <AlertDescription className="text-xs">
            ✓ Изменения применены в {savedAt}. Боковая панель обновится при следующем переходе.
          </AlertDescription>
        </Alert>
      )}

      <section>
        <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Основные разделы
        </div>
        <div className="divide-y divide-border/60 overflow-hidden rounded-lg border bg-card">
          {mainNavigation(canTransfer).map((item) => (
            <NavRow
              key={item.key}
              item={item}
              isHidden={hidden.has(item.key)}
              onToggle={() => toggle(item.key, item.protected)}
            />
          ))}
        </div>
      </section>

      {isAdmin && (
        <section>
          <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Админ-разделы
          </div>
          <div className="divide-y divide-border/60 overflow-hidden rounded-lg border bg-card">
            {ADMIN_NAV.map((item) => (
              <NavRow
                key={item.key}
                item={item}
                isHidden={hidden.has(item.key)}
                onToggle={() => toggle(item.key)}
              />
            ))}
          </div>
        </section>
      )}

      <Alert className="text-xs">
        <AlertDescription>
          Скрытые разделы остаются доступны по прямой ссылке — это только настройка отображения в
          боковой панели.
        </AlertDescription>
      </Alert>

      <IntegrationsLink />

      <AiSettingsLink />

      <FormatSection />

      <DangerZone />
    </div>
  );
}

function IntegrationsLink() {
  return (
    <section>
      <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        Интеграции
      </div>
      <Link
        href="/app/settings/integrations"
        className="flex items-center gap-3 rounded-lg border bg-card px-3 py-3 transition-colors hover:bg-muted/40"
      >
        <Plug className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">Маркетплейсы (Ozon, …)</div>
          <div className="truncate text-[11px] text-muted-foreground">
            Подключить Seller API для синхронизации цен, остатков и комиссий
          </div>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
      </Link>
    </section>
  );
}

function AiSettingsLink() {
  return (
    <section>
      <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        AI
      </div>
      <Link
        href="/app/settings/ai"
        className="flex items-center gap-3 rounded-lg border bg-card px-3 py-3 transition-colors hover:bg-muted/40"
      >
        <Sparkles className="h-4 w-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">AI Настройки</div>
          <div className="truncate text-[11px] text-muted-foreground">
            Подключить свои API ключи (DeepSeek, Yandex GPT, GigaChat и другие)
          </div>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
      </Link>
    </section>
  );
}

function NavRow({
  item,
  isHidden,
  onToggle,
}: {
  item: NavItem;
  isHidden: boolean;
  onToggle: () => void;
}) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={item.protected}
      className={
        item.protected
          ? 'flex w-full items-center gap-3 px-3 py-2.5 text-left opacity-60'
          : 'flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted/40'
      }
    >
      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{item.label}</span>
          {item.protected && (
            <span className="inline-flex h-4 items-center rounded-full bg-muted px-1.5 text-[10px] font-medium text-muted-foreground">
              всегда
            </span>
          )}
        </div>
        <div className="truncate text-[11px] text-muted-foreground">{item.description}</div>
      </div>
      <div className="shrink-0">
        {isHidden ? (
          <span className="inline-flex h-6 items-center gap-1 rounded-full bg-muted px-2 text-[10px] font-medium text-muted-foreground">
            <EyeOff className="h-3 w-3" /> скрыт
          </span>
        ) : (
          <span className="inline-flex h-6 items-center gap-1 rounded-full bg-emerald-50 px-2 text-[10px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200 dark:bg-emerald-950 dark:text-emerald-400 dark:ring-emerald-800">
            <Eye className="h-3 w-3" /> виден
          </span>
        )}
      </div>
    </button>
  );
}

function FormatSection() {
  const { settings, update } = useFormatSettings();

  return (
    <section>
      <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        Формат отображения
      </div>
      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border bg-card">
        <button
          type="button"
          onClick={() => update({ showKopecks: !settings.showKopecks })}
          className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted/40"
        >
          <Coins className="h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Показывать копейки</div>
            <div className="truncate text-[11px] text-muted-foreground">
              Дробная часть сумм: 1 234,56 ₽ вместо 1 235 ₽
            </div>
          </div>
          <div className="shrink-0">
            <div
              className={
                'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ' +
                (settings.showKopecks ? 'bg-primary' : 'bg-muted')
              }
            >
              <span
                className={
                  'inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ' +
                  (settings.showKopecks ? 'translate-x-[18px]' : 'translate-x-0.5')
                }
              />
            </div>
          </div>
        </button>
      </div>
    </section>
  );
}
