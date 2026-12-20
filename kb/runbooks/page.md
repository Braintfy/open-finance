---
id: page
title: Add a private hub page
read_when: Adding a section, menu entry, route or admin page
owns: []
sources: ["src/app/app/marketplaces/transfer/page.tsx","src/app/app/layout.tsx","src/app/app/settings/settings-client.tsx","src/components/command-palette.tsx","src/middleware.ts","next.config.mjs","docs/HUB_PLAN.md","docs/HUB_UI.md"]
updated: 2026-12-20
---
<!-- // PURPOSE: Register one authenticated section and check every entry point. -->

# New page or navigation

1. Start from [hub goals](../../docs/HUB_PLAN.md) section 4 and [UI guidance](../../docs/HUB_UI.md). Use a normal App Router page with tabs or tables. The working example is `src/app/app/marketplaces/transfer/page.tsx`. Use the [block checklist](block.md) for dashboard tiles and existing grids.
2. Add `src/app/app/<slug>/page.tsx` at `/app/<slug>`. Start new source files with `// PURPOSE:`. Set a Russian title. Keep private pages out of public links, sitemaps and structured data. Check robots metadata for no indexing. Keep seller content out of static builds.
3. Call `requireTenant()` on the server and `requireTenantRoute()` in each `src/app/api/<domain>/route.ts`. Enforce role, tenant, account ownership and workspace independently of menu visibility. Use [DB checks](db.md) for persistence. Keep client props minimal. Never send credentials.
4. Register the same key, label and URL everywhere it applies. Search both `product-transfer` and `/app/unit-economics` for examples.
   - `src/app/app/layout.tsx` — `mainNavAll` or `adminNavAll`. Reserve `protected` for items users cannot hide. For admin routes verify the server-side global role check matches the menu gate.
   - `src/app/app/settings/settings-client.tsx` — `MAIN_NAV` or `ADMIN_NAV`. Sidebar layout `nav` belongs to the default workspace.
   - `src/components/command-palette.tsx` — search terms, shortcut and destination for accessible commands. Keep restricted actions role-aware.
   - Add relevant links from settings, integrations or admin. Check `next.config.mjs` redirects for moved paths, production CSP for new resources and `src/middleware.ts` for auth. Validate redirects as internal paths.
5. Bound queries, page size and polling. Whitelist URL state, ignore unknown keys and use private no-store responses or scoped cache keys with expiry. Check slow calls, errors and log growth without recording personal data.
6. Add a regression for the route or its data loader. Run `python -X utf8 tools/run_tests.py workspace-templates` for shared navigation. Verify direct links, login return, forbidden access, hide/show, reload, palette, keyboard, empty and error states. Check the real destination from every entry point.

Finish with [testing](../workflow/testing.md), [browser checks](../workflow/ui.md), [pitfalls](../workflow/pitfalls.md) and [release](release.md) when shipping.
