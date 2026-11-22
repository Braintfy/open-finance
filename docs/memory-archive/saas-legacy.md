# Наследие SaaS — вынесено из MEMORY.md 2026-11-22

> Код ещё в репозитории, но по `docs/HUB_PLAN.md` подлежит удалению (152-ФЗ, удаление аккаунта) или заморожен (RAG, оркестратор). Читать только при работе с этими файлами.

## Аккаунт / 152-ФЗ (краткая навигация, v0.44.0)

- **Согласие на ПДн:** `users.consent_version`/`consent_at`; версия и реквизиты оператора (плейсхолдеры!) — `src/lib/legal.ts` (`PRIVACY_POLICY_VERSION`). Обязательный чекбокс на `/register` + валидация `consent` в `/api/auth/register` → пишется в `register()` action.
- **Privacy policy:** публичная `/privacy` (`src/app/privacy/page.tsx`), добавлена в `PUBLIC_PATHS` middleware.
- **Удаление аккаунта (ручное подтверждение super_admin):** таблица `account_deletion_requests` (FK `SET NULL` + email-снапшот → строка-аудит переживает удаление), queries `src/lib/account/deletion-queries.ts`. Self-service — settings `danger-zone.tsx` + `/api/account/{deletion-request,ai-data}`. Очередь — `/app/admin/deletion-requests` + `/api/admin/deletion-requests` (POST=super_admin, каскад tenant+user через FK CASCADE).
- **Очистка AI-данных:** `clearUserAiData()` — отчёты блоков/разделов + Ozon AI-инсайты + BYOK (`user_ai_credentials`), скоуп tenant+user.
- **Миграция:** `drizzle/0009_conscious_squirrel_girl.sql` / `drizzle/init/15-account-deletion.sql` (НЕ применять автоматически — команды пользователю).


## RAG / AI Orchestrator (TODO)

- Schema готова: `src/lib/db/schema/ai.ts` (`memory_chunks`, `ai_usage`, `ai_audit_log`, `ai_agents`).
- `src/lib/ai/orchestrator.ts` пока scaffold.
- `src/lib/ai/memory/search.ts` TODO для hybrid semantic + full-text + RRF.
- Векторные индексы вручную: `drizzle/init/02-vector-indexes.sql`.

