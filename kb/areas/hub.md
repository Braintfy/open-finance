---
id: hub
title: Seller hub and navigation
read_when: Navigation, workspaces and shared controls
owns: ["src/app/*.tsx","src/app/*.css","src/app/app/*.tsx","src/app/app/settings/**","src/app/app/dashboard/**","src/app/app/onboarding/**","src/app/app/marketplace/**","src/app/api/workspace/**","src/app/api/workspaces/**","src/app/api/onboarding/**","src/components/*.tsx","src/components/hub-navigation.ts","src/components/ui/**","src/components/workspaces/**","src/lib/workspaces/**","src/lib/onboarding/**","src/lib/modules/**","src/lib/utils.ts","src/lib/version.ts","src/lib/api-error.ts","src/lib/redis.ts","src/lib/format-settings.tsx","src/instrumentation.ts","next.config.mjs","package.json"]
sources: ["docs/HUB_PLAN.md","docs/HUB_UI.md","src/lib/modules/registry.ts","src/app/app/layout.tsx","src/components/command-palette.tsx","src/lib/workspaces/active.ts"]
guides: ["page","ui"]
tests: ["workspace-templates","blockgrid-responsive"]
tags: ["menu","sidebar","command-palette","workspace","layout","dashboard","настройки","меню","кабинет","навигация","раздел","страница","UI"]
updated: 2026-12-20
---
<!-- // PURPOSE: Seller hub and navigation. -->
# Seller hub and navigation

Open Finance is a private seller hub. Next.js routes use literal `src/app/app` for `/app`.
A normal standalone section can follow `src/app/app/marketplaces/transfer/page.tsx`.
Keep BlockGrid for existing layouts and dashboard tiles. The module registry is in `src/lib/modules/registry.ts`.

Distinguish the membership role, platform admin and active user workspace. A workspace selection
does not grant access to another tenant. Check both the singular workspace API and plural APIs.
A page needs navigation, visibility settings and search registration, see [page](../runbooks/page.md).
Confirm the destination exists before adding links. Always check the code behind historical plan items.
