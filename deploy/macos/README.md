# deploy/macos — хаб на MacBook

Канон установки — `docs/DEPLOY_MAC.md`; рутина обновления — скил `.claude/skills/of-deploy-mac/SKILL.md`.
**На настоящем Mac ещё не запускалось** — первый проход вместе с агентом, правки по ходу.

| Файл | Где запускается | Что делает |
|---|---|---|
| `export-from-pc.ps1` | Windows-ПК | пакет переноса: дамп базы, число строк, `.env.local`, `SERVER.local.md`, `.local/private`, sha256; `-MacHost` — отправка по `scp` |
| `import-on-mac.sh` | Mac | проверка sha256, роль и база, восстановление, сверка числа строк, сборка `.env.production` |
| `install-launchd.sh` | Mac, `sudo` | ставит или снимает службы из `launchd/*.plist` в `/Library/LaunchDaemons` |
| `of-run.sh` | launchd | единый запуск служб `postgres`, `app`, `ozon-sync`, `backup`; суточные логи |
| `deploy.sh` | Mac | `git pull` → install → build → проверка миграций → рестарт → health |
| `of-backup.sh` | launchd, 04:30 | архив: дамп + секреты + число строк + sha256, ротация, копия на внешний диск |
| `lib.sh` | — | общие пути, `PATH` для launchd, загрузка `.env` без `eval`, ротация логов |
| `table-counts.sql` | — | точное число строк каждой таблицы — эталон сверки переноса и бэкапа |
| `launchd/*.plist` | — | шаблоны служб; `__USER__`, `__APP_DIR__`, `__BREW__`, `__LOG_DIR__` подставляет установщик |

Общие правила: секреты и база в git не попадают; миграции скрипты не запускают, а печатают команды; системный `bash` на macOS — 3.2, поэтому без возможностей bash 4.
