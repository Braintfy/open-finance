---
id: storage
title: Database and application isolation
read_when: Schemas, isolation and data upgrades
owns: ["src/lib/db/**","drizzle/**","drizzle.config.ts","src/lib/workspaces/**","src/app/api/workspaces/**"]
sources: ["src/lib/db/client.ts","src/lib/db/schema/index.ts",".cursor/rules/drizzle.mdc","docs/TENANT_SCOPING.md"]
guides: ["db"]
tests: ["transfer-draft","workspace-templates","metrics-lines"]
tags: ["sql","schema","postgres","pgvector","migrate","migration","база","миграция","схема","данные"]
updated: 2026-12-20
---
<!-- // PURPOSE: Database and application isolation. -->
# Database and application isolation

The server database is authoritative. The older PC copy is unsuitable for testing current schema without
isolation. Never point a local test runner at production. No database RLS. Use the app's scoped queries.

Find schema exports in `src/lib/db/schema/index.ts`. Resolve user workspace before layout operations.
Check raw SQL date casts, JSONB merge semantics, conflict keys, partial indexes and deployment order.
Use [schema checks](../runbooks/db.md) for migration parity. Inspect an existing table's domain
card as well when changing columns or imports.
