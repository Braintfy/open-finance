# deploy/macos — прод-сервер на Mac

Канон (паспорт, деплой, перенос базы, бэкап, HTTPS) — `docs/DEPLOY_MAC.md`; рутина обновления — скил `.claude/skills/of-deploy-mac/SKILL.md`.
Работает на `of-server.local` с 2026-12-09: Postgres и Caddy в Docker, службы — LaunchAgents пользователя `local.openfinance.*`, без `sudo`.

| Файл | Где запускается | Что делает |
|---|---|---|
| `deploy.sh` | сервер (или `ssh of-server …`) | `git fetch` → гейт миграций → `git pull` → install → build → (`--migrate`: бэкап → миграции) → рестарт → health |
| `check-https.sh` | Mac | Проверяет сертификат Caddy, адрес входа из закладки Ozon и ответ страницы входа без сессии |
| `install.sh` | сервер | идемпотентно: каталоги, контейнеры, plist-ы из `launchd/` → `~/Library/LaunchAgents`; `--restart`, `--uninstall`; `--system` (sudo) — опция LaunchDaemons |
| `of-run.sh` | launchd | единый запуск служб `app`, `ozon-sync`, `backup` (и `postgres` в режиме Homebrew); суточные логи; расписания по московскому часу; `--now` |
| `of-backup.sh` | launchd через `of-run.sh backup` | архив: дамп + проверка + число строк + секреты + CA Caddy + plist-ы + sha256; gpg; ротация 14; копия на внешний диск |
| `import-on-mac.sh` | сервер | пакет с ПК: sha256 → проверка «база без данных» → бэкап → восстановление → сверка числа строк → `.env.production` → запуск; `--check-target` — только проверка |
| `export-from-pc.ps1` | Windows-ПК | пакет переноса: дамп, число строк, `.env.local`, `SERVER.local.md`, `.local/private`, sha256; `-MacHost` — отправка по `scp` |
| `ssh-keys-only.sh` | сервер, `sudo`, владелец | отключает вход по паролю в SSH, если ключи уже добавлены |
| `docker-compose.server.yml` | — | проект `openfinance-server`: Postgres 16 + pgvector (`127.0.0.1:5434`), Caddy (профиль `https`) |
| `Caddyfile` | — | HTTPS для LAN с внутренним CA: `of-server.local`, `192.168.31.55`, `localhost` |
| `lib.sh` | — | пути, PATH для launchd (Volta, Docker CLI), `TZ=Europe/Moscow`, загрузка `.env` без `eval`, доступ к базе в режимах Docker/Homebrew, управление службами |
| `table-counts.sql` | — | точное число строк каждой таблицы — эталон сверки переноса и бэкапа |
| `launchd/*.plist` | — | шаблоны служб `local.openfinance.{app,ozon-sync,backup,awake,postgres}`; `__HOME__`, `__APP_DIR__`, `__LOG_DIR__` подставляет `install.sh` |

Общие правила: секреты и база в git не попадают; миграции применяются только `deploy.sh --migrate` после «да» владельца; системный `bash` на macOS — 3.2, поэтому без возможностей bash 4; прод-каталог `~/srv/open-finance` — чистый клон, правок руками нет.
