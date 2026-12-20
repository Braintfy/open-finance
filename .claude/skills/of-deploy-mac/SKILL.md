---
name: of-deploy-mac
version: 0.2.0
description: |
  Canonical production deploy routine for Open Finance on the Mac server of-server.local (Docker Postgres + Caddy, user LaunchAgents local.openfinance.*): preflight → git push → ssh deploy.sh (fetch → migrations gate → pull → install → build → restart → health). Wraps deploy/macos/deploy.sh.
  TRIGGER when: user says «задеплой», «выкати на прод», «обнови сервер», «обнови хаб», «релиз на Mac», or a finished change must reach the production server.
  DO NOT TRIGGER when: first-time setup of a Mac or moving the database from the PC (docs/DEPLOY_MAC.md §5, §10), the legacy Raspberry Pi (of-deploy-pi), local dev work, or migration mechanics only (of-db-migrate).
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Прод-деплой Open Finance на Mac-сервер

> **Паспорт, перенос базы, бэкап, HTTPS** — `docs/DEPLOY_MAC.md`. Этот скил — рутина обновления живого сервера.
> **Статус 0.2.0 (2026-12-09):** сверен с первым реальным деплоем на `of-server.local` (`deploy.sh --migrate`, 0016–0017).
> Секретов здесь нет: они в `SERVER.local.md` (вне git). Версии не хардкодим — источник первый `## [X.Y.Z]` в `CHANGELOG.md`.

## Координаты

| Что | Значение |
|---|---|
| Сервер | `ssh of-server` (= `firay@of-server.local`, `192.168.31.55`; ключ — `docs/DEPLOY_MAC.md` §3) |
| Прод-каталог | `~/srv/open-finance` — чистый клон, код приходит только `git pull` |
| Службы | `gui/$(id -u)/local.openfinance.{app,ozon-sync,backup,awake}` (LaunchAgents, без sudo) |
| База | `docker exec -it openfinance-postgres psql -U openfinance_user -d openfinance` |
| Логи | `~/Library/Logs/open-finance/<служба>-ГГГГММДД.log` |
| Адрес | `https://of-server.local` (Caddy → `:3000`) |

## 0. Пред-полётные проверки

1. **Верификация зелёная** — скил `of-verify` в рабочей копии. Красное не деплоим.
2. **Всё закоммичено и запушено** — прод берёт код только из `origin/main`. Коммит и пуш агент делает сам (правило владельца 2026-11-19) после просмотра диффа на секреты.
3. **Новые миграции?** `git diff --stat <прод-HEAD>..origin/main -- drizzle/` (прод-HEAD: `ssh of-server 'git -C ~/srv/open-finance rev-parse --short HEAD'`). Есть — деплой «с миграцией» (шаг 2), нужен «да» владельца.

## 1. Деплой

```bash
ssh of-server 'bash ~/srv/open-finance/deploy/macos/deploy.sh'
```

Скрипт проверяет чистоту клона, отсутствие активного синка и отставания миграций до pull. После сборки и перезапуска проверяет здоровье базы и переход на вход по закладке без сессии (`deploy/macos/check-https.sh`). При изменении Caddyfile проверьте его в контейнере и перезапустите Caddy по §4 паспорта сервера.

Код 3 — в `origin/main` есть неприменённые миграции; **ничего не изменено**. Переход к шагу 2.

## 2. Миграции — только после «да» владельца

```bash
ssh of-server 'bash ~/srv/open-finance/deploy/macos/deploy.sh --migrate'
```
Порядок внутри: бэкап (`of-backup.sh`) → `pnpm db:migrate` с окружением прода → `drizzle/init/02-vector-indexes.sql` → старт. Механика и починка журнала — `of-db-migrate`. `pnpm db:push` на проде запрещён навсегда.

## 3. Health — деплой без него не завершён

`deploy.sh` проверяет сам; руками:
```bash
ssh of-server 'curl -s http://127.0.0.1:3000/api/health; bash ~/srv/open-finance/deploy/macos/install.sh | tail -7'
ssh of-server 'tail -50 ~/Library/Logs/open-finance/app-$(date +%Y%m%d).log'
```
Зелено, когда: `version` = первый `## [X.Y.Z]` в `CHANGELOG.md`, `db` = `ok`, `local.openfinance.app` — `running`, в логе за окно рестарта нет фатальных ошибок, `https://of-server.local/login` открывается.

При изменении Compose до обновления проверить именованные тома и сделать бэкап. После обновления сверить тома, CA, число строк и ротацию журналов обоих контейнеров по §4 паспорта.

## 4. Откат

1. **Без миграций:** на сервере `cd ~/srv/open-finance && git checkout <прошлый коммит>` → `pnpm install --frozen-lockfile` → `launchctl bootout gui/$(id -u)/local.openfinance.app` → `(. deploy/macos/lib.sh && of_load_env && NODE_ENV=production pnpm build)` → `bash deploy/macos/install.sh` → после починки в `main` — `git checkout main` и обычный `deploy.sh`.
2. **С миграцией:** откатывать вместе с базой из бэкапа шага 2 (`docs/DEPLOY_MAC.md` §6, `pg_restore --clean --if-exists`). Всё записанное после бэкапа теряется — только по согласию владельца, перед этим снять текущий бэкап.
3. Служба не поднимается: `app-<дата>.log` и `launchd-app.err`; типовые причины — Docker Desktop не запущен, нет секрета в `.env.production`, появился `.env.local`, нет сборки `.next`.

## 5. Отчёт владельцу

Что уехало (диапазон коммитов из вывода `deploy.sh`), были ли миграции и какие, путь к бэкапу, результат health по пунктам шага 3.
