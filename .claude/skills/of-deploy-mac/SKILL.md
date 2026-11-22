---
name: of-deploy-mac
version: 0.1.0
description: |
  Canonical production deploy routine for Open Finance on the MacBook hub server (launchd + Homebrew Postgres + Tailscale): preflight → git pull → install → build → migrations gate → restart → health. Wraps deploy/macos/deploy.sh.
  TRIGGER when: user says «задеплой», «выкати на прод», «обнови сервер», «обнови хаб», «релиз на Mac», or a finished change must reach the production hub.
  DO NOT TRIGGER when: first-time setup of the Mac or data transfer from the PC (that is docs/DEPLOY_MAC.md phases A-H), the legacy Raspberry Pi (of-deploy-pi), local dev work, or migration mechanics only (of-db-migrate).
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Прод-деплой Open Finance на Mac-хаб

> **Первичная установка и перенос с ПК** — `docs/DEPLOY_MAC.md`. Этот скил — рутина обновления уже живого сервера.
> **Статус 0.1.0:** написан до появления Mac; первый реальный деплой сверить с текстом и поднять версию скила.
> Секретов и адресов здесь нет: они в `SERVER.local.md` (вне git). Версии не хардкодим — источник первый `## [X.Y.Z]` в `CHANGELOG.md`.

## Координаты

| Что | Значение |
|---|---|
| Прод-каталог | `~/srv/open-finance` — чистый клон, правок руками нет, код приходит только `git pull` |
| Службы | `system/local.openfinance.{postgres,app,ozon-sync,backup}` (`/Library/LaunchDaemons`) |
| База | `psql -h /tmp -p 5434 -d openfinance` (пользователь macOS — суперпользователь кластера) |
| Логи | `~/Library/Logs/open-finance/<служба>-ГГГГММДД.log` |
| Адрес | `https://<имя>.<tailnet>.ts.net` (`tailscale serve` → `127.0.0.1:3000`) |

Агент работает либо прямо на Mac, либо с ПК по `ssh <пользователь>@<имя>.local` (ключ — `SERVER.local.md`).

## 0. Пред-полётные проверки

1. **Верификация зелёная** — скил `of-verify` в рабочей копии. Красное не деплоим.
2. **Всё закоммичено и запушено** — прод берёт код только из `origin/main`. Коммит и пуш агент делает сам (правило владельца 2026-11-19) после просмотра диффа на секреты.
3. **Новые миграции?** `git diff --stat <прод-HEAD>..origin/main -- drizzle/` — если есть, деплой идёт «с миграцией» (шаг 2).
4. Синк Ozon не идёт — `deploy.sh` проверяет сам и отказывается рестартовать посреди синка.

## 1. Деплой

```bash
cd ~/srv/open-finance && bash deploy/macos/deploy.sh
```

Скрипт: проверяет, что прод-каталог чистый и `.env.local` там нет → `git pull --ff-only` → `pnpm install --frozen-lockfile` → `pnpm build` с окружением прода (`NEXT_PUBLIC_*` вшиваются здесь) → сверяет число миграций в репозитории и в базе → `launchctl kickstart -k system/local.openfinance.app` → ждёт `"db":"ok"` от `/api/health`.

Код возврата 3 — есть неприменённые миграции, рестарт не сделан, старый код работает на старой схеме. Переход к шагу 2.

## 2. Миграции — только после «да» владельца

Порядок: бэкап → миграция → **сразу** рестарт. Команды печатает сам `deploy.sh`; механика и починка журнала — `of-db-migrate`.

```bash
bash deploy/macos/of-backup.sh
(. deploy/macos/lib.sh && of_load_env .env.production && pnpm db:migrate)
bash deploy/macos/deploy.sh --restart-only
```

`pnpm db:push` на проде запрещён навсегда.

## 3. Health — деплой без него не завершён

```bash
curl -s http://127.0.0.1:3000/api/health          # status ok, db ok, version = CHANGELOG
sudo launchctl print system/local.openfinance.app | grep -E 'state|pid|last exit'
tail -50 ~/Library/Logs/open-finance/app-$(date +%Y%m%d).log
```

Зелено, когда: `version` в ответе совпадает с первым `## [X.Y.Z]` в `CHANGELOG.md`, `db` = `ok`, в логе за окно рестарта нет фатальных ошибок, хаб открывается по адресу Tailscale.

## 4. Откат

1. **Без миграций:** `git checkout <прошлый коммит>` в прод-каталоге → `pnpm install --frozen-lockfile` → сборка и рестарт (`deploy.sh` требует ветку, поэтому шаги руками) → после починки вернуть `git checkout main`.
2. **С миграцией:** откатывать вместе с базой из архива шага 2 (`pg_restore --clean --if-exists`). Всё записанное после бэкапа теряется — только по согласию владельца, перед этим снять текущий дамп.
3. Служба не поднимается: лог `app-<дата>.log` и `launchd-app.err`; типовые причины — нет секрета в `.env.production`, появился `.env.local`, нет сборки `.next`.

## 5. Отчёт владельцу

Что уехало (диапазон коммитов), были ли миграции и какие, путь к бэкапу, результат health по пунктам шага 3.
