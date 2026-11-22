# DEPLOY_MAC.md — хаб на MacBook: первая установка и перенос с ПК

> **Канон этапа 0 с 2026-11-22** (решение владельца: сервером-хабом становится MacBook; Pi 5 с NVMe снят, см. `docs/HUB_PLAN.md`, этап 0).
> Рутина обновления уже живого сервера — скил `.claude/skills/of-deploy-mac/SKILL.md`. Скрипты — `deploy/macos/` (обзор — `deploy/macos/README.md`).
> **Ни один скрипт ещё не запускался на настоящем Mac:** первый проход делаем вместе, правя по ходу. Абсолютных путей и адресов здесь нет; они попадут в `SERVER.local.md` (вне git).

## 0. Как это устроено

```
телефон, ПК ──Tailscale (HTTPS, <имя>.<tailnet>.ts.net)──┐
                                                         ▼
MacBook ── tailscale serve :443 ──> next start 127.0.0.1:3000   (launchd, ОДИН процесс)
                                        ├─> Postgres 16 + pgvector  127.0.0.1:5434  (launchd)
                                        └─> задания launchd: бэкап 04:30, синк Ozon 05:30
```

| Что | Где на Mac |
|---|---|
| Прод-копия кода | `~/srv/open-finance` — чистый клон, только `git pull` |
| Рабочая копия для разработки (если понадобится) | `~/open-finance`, своя база `openfinance_dev` |
| Окружение прода | `~/srv/open-finance/.env.production` (600, вне git) |
| База | Homebrew `postgresql@16`, данные `/opt/homebrew/var/postgresql@16`, порт 5434, база `openfinance`, роль `openfinance_user` |
| Пароль роли базы | `~/.of-pg-pass` (600) |
| Службы | `/Library/LaunchDaemons/local.openfinance.{postgres,app,ozon-sync,backup}.plist` |
| Логи | `~/Library/Logs/open-finance/<служба>-ГГГГММДД.log`, хранятся 14 дней и не больше 1 ГБ |
| Бэкапы | `~/of-backups`, 14 последних + копия на внешний диск (`OF_BACKUP_MIRROR`) |
| Бизнес-файлы из `.local/private` | `~/of-private` (700) |

Почему так, а не как на Pi:
- **Postgres из Homebrew, а не Docker.** Docker Desktop на Mac стартует только после входа пользователя и держит виртуальную машину; служба launchd поднимает базу при загрузке без входа. Дамп переезжает через `pg_dump`/`pg_restore`, версия та же — 16.
- **launchd вместо systemd.** Юниты из `deploy/{ozon-sync,backup,pi-status,xray}` остаются для Linux; логика скриптов та же.
- **Tailscale вместо nginx и сертификатов.** Прод-cookie `secure`, по HTTP вход невозможен. `tailscale serve` даёт HTTPS с настоящим сертификатом на имени в частной сети, наружу ничего не открывается. Это ответ на вопрос 5 из `HUB_PLAN.md` §8 — **рекомендация, ждёт подтверждения владельца**. Если выбор будет WireGuard до своего VPS, меняется только фаза G.
- **VPN для внешнего AI (Xray) не переносим сразу:** AI заморожен (`HUB_PLAN.md` §2). Понадобится — отдельной задачей.

## 1. Что сделать владельцу до первого сообщения с Mac

1. Обновить macOS. Имя компьютера — короткое, латиницей (Настройки → Основные → Общий доступ → Локальное имя хоста), например `of-hub`.
2. Решить про **FileVault** (раздел «Решения» ниже). Рекомендация: включить.
3. Поставить инструменты разработчика: `xcode-select --install`.
4. Поставить Homebrew с brew.sh (одна команда из окна Терминала).
5. Поставить приложение Claude, войти, открыть Code и в нём папку, куда склонировать репозиторий:
   ```bash
   git clone https://github.com/Braintfy/open-finance.git ~/open-finance
   ```
6. Склонировать приватный репозиторий бизнес-файлов: `git clone https://github.com/Braintfy/open-finance-private.git ~/of-private` (понадобится вход в GitHub — `gh auth login` или токен).
7. Включить **Удалённый вход** (Настройки → Основные → Общий доступ → Удалённый вход) — по нему ПК отправит пакет с базой и ключами.
8. Написать агенту на Mac: «загрузи контекст Open Finance и продолжай по docs/DEPLOY_MAC.md». Всё остальное агент делает сам, команды с `sudo` подтверждает владелец.

## 2. Фаза A — macOS как сервер

```bash
sudo systemsetup -settimezone Europe/Moscow        # задания launchd идут по местному времени
sudo pmset -a sleep 0 disksleep 0 displaysleep 10 powernap 0 womp 1 autorestart 1 tcpkeepalive 1
sudo pmset -a disablesleep 1                        # не засыпать с закрытой крышкой
pmset -g                                            # проверить, что встало
```

- **Крышка закрыта, питание подключено.** `disablesleep` — недокументированный, но рабочий флаг; проверить на месте: закрыть крышку и через минуту открыть хаб с телефона.
- **Батарея — встроенный ИБП** (пункт 7 этапа 0 закрыт железом). Для постоянной работы от сети включить «Оптимизированную зарядку»; если в настройках аккумулятора есть ограничение заряда — 80 %.
- **Обновления:** загружать автоматически, устанавливать вручную — иначе Mac перезагрузится ночью сам. Перезагружаться через `sudo fdesetup authrestart` (с FileVault пропускает экран разблокировки один раз).
- **Брандмауэр** включить; входящие разрешить только `tailscaled` и `sshd`.
- **SSH только по ключу:** ключ ПК — в `~/.ssh/authorized_keys`, затем в `/etc/ssh/sshd_config.d/100-of.conf` строки `PasswordAuthentication no` и `KbdInteractiveAuthentication no`, `sudo launchctl kickstart -k system/com.openssh.sshd`. Проверить вход по ключу ДО отключения пароля.

## 3. Фаза B — окружение

```bash
brew install git node@22 postgresql@16 tailscale gnupg
corepack enable --install-directory "$(brew --prefix node@22)/bin"
corepack prepare pnpm@9.12.3 --activate

# pgvector под postgresql@16 — из исходников, версия зафиксирована
git clone --branch v0.8.1 --depth 1 https://github.com/pgvector/pgvector.git /tmp/pgvector
make -C /tmp/pgvector PG_CONFIG="$(brew --prefix postgresql@16)/bin/pg_config"
make -C /tmp/pgvector install PG_CONFIG="$(brew --prefix postgresql@16)/bin/pg_config"
rm -rf /tmp/pgvector
```

- `node@22` и `postgresql@16` в Homebrew keg-only: в `PATH` их не кладём, скрипты `deploy/macos` берут абсолютные пути (`lib.sh`).
- На Intel-Mac префикс Homebrew — `/usr/local`: задать `OF_BREW=/usr/local` для всех скриптов.
- Тег pgvector сверить с github.com/pgvector/pgvector/tags перед установкой.

## 4. Фаза C — база

Homebrew уже создал кластер (`initdb --locale=C -E UTF-8`, локальный вход без пароля для пользователя macOS). Сервер слушает только `127.0.0.1` и сокет в `/tmp`.

```bash
git clone https://github.com/Braintfy/open-finance.git ~/srv/open-finance
brew services stop postgresql@16 2>/dev/null || true     # своя служба вместо brew services
sudo bash ~/srv/open-finance/deploy/macos/install-launchd.sh postgres
"$(brew --prefix postgresql@16)/bin/pg_isready" -h /tmp -p 5434
```

Роль, базу и расширения создаёт `import-on-mac.sh` в фазе D.

## 5. Фаза D — перенос данных с ПК

Секреты и база **в git не попадают никогда** (жёсткие правила 1 и 3; репозиторий публичный, ветка в нём тоже публичная). Переносим пакетом по SSH внутри домашней сети.

**На ПК** (Docker Desktop запущен, контейнер базы поднят, синк не идёт):
```powershell
powershell -ExecutionPolicy Bypass -File deploy\macos\export-from-pc.ps1 -MacHost <пользователь>@<имя-mac>.local
```
Скрипт делает свежий `pg_dump`, считает строки в каждой таблице, кладёт рядом `.env.local` (в нём `MARKETPLACE_SECRET_KEY` и `INBOX_SECRET_KEY` — без них ключи Ozon в базе не расшифруются), `SERVER.local.md`, `.local/private`, считает sha256 и отправляет по `scp`.

**На Mac:**
```bash
cd ~/srv/open-finance
bash deploy/macos/import-on-mac.sh ~/of-transfer/<метка> --url https://<имя>.<tailnet>.ts.net
```
Скрипт проверяет sha256, создаёт роль с новым паролем и базу, ставит расширения, восстанавливает дамп, **сверяет число строк по каждой таблице с ПК** и собирает `.env.production`: ключи шифрования переносятся как есть, а `NODE_ENV`, `DATABASE_URL`, адрес и флаги прода задаются заново. Непустую базу он не трогает.

После проверки удалить пакет на обеих машинах (`~/of-transfer/<метка>` и `.local\mac-transfer\<метка>`) — в нём секреты.

**Pi и ПК после переезда.** На Pi с v0.54 в 05:30 тоже работает синк Ozon. Два синка одного магазина делят лимит API, поэтому до первого ночного синка на Mac таймер на Pi выключить (`sudo systemctl disable --now of-ozon-sync.timer`) или выключить Pi совсем. База на ПК с этого момента устаревает, работать с ней только как с копией.

## 6. Фаза E — приложение

```bash
cd ~/srv/open-finance
bash deploy/macos/deploy.sh
```
Первый прогон сделает `pnpm install --frozen-lockfile` и `pnpm build` с окружением прода. Если журнал миграций отстаёт (на ПК применена 0016, дамп её несёт), скрипт остановится и напечатает команды. Применять их — по скилу `of-db-migrate`, только после «да» владельца. До фазы F рестарт закончится ошибкой «служба не установлена» — это ожидаемо.

## 7. Фаза F — службы launchd

```bash
sudo bash deploy/macos/install-launchd.sh            # postgres, app, ozon-sync, backup
sudo launchctl print system/local.openfinance.app | grep -E 'state|pid|last exit'
curl -s http://127.0.0.1:3000/api/health             # {"status":"ok",...,"db":"ok"}
```

- `local.openfinance.app` — `KeepAlive`: launchd поднимет процесс после падения, не чаще раза в 10 секунд. **Только один экземпляр**: лимиты Ozon, rate-limit и кэши живут в памяти процесса.
- `ozon-sync` и `backup` — по календарю. Если Mac был выключен в момент запуска, задание не догоняется (в отличие от `Persistent=true` в systemd); пропуск видно по отсутствию лога за день. Окна стейджей скользящие, следующий прогон дотянет пропущенное.
- Разово запустить: `sudo launchctl kickstart system/local.openfinance.ozon-sync`.
- Снять: `sudo bash deploy/macos/install-launchd.sh --uninstall`.

## 8. Фаза G — доступ отовсюду (Tailscale)

```bash
sudo brew services start tailscale          # демон при загрузке, без входа в систему
sudo tailscale up --hostname=of-hub
sudo tailscale serve --bg --https=443 http://127.0.0.1:3000
tailscale serve status
```
В админке Tailscale включить MagicDNS и HTTPS-сертификаты. Адрес хаба — `https://of-hub.<tailnet>.ts.net`; он же `APP_URL` и `NEXTAUTH_URL` в `.env.production` (после правки — `bash deploy/macos/deploy.sh --restart-only`). Телефон и ПК — приложение Tailscale с тем же аккаунтом. Из интернета хаб не виден; Funnel не включать.

## 9. Фаза H — бэкапы

- Ночной архив в 04:30 — `deploy/macos/of-backup.sh`: дамп + проверка `pg_restore --list` + секреты + точное число строк + sha256. Шифрование: `brew install gnupg`, парольная фраза в `~/.of-backup-pass` (600) и копией в `SERVER.local.md`.
- **Вторая копия обязательна:** внешний диск (`OF_BACKUP_MIRROR` в `EnvironmentVariables` plist-а бэкапа) или регулярная выгрузка на ПК по `scp`. Архив на том же SSD от отказа диска не спасает.
- **Проверка восстановлением** — сразу после первой ночи и раз в месяц:
  ```bash
  mkdir /tmp/ofb && tar -xf ~/of-backups/of-backup-<метка>.tar -C /tmp/ofb && cat /tmp/ofb/MANIFEST
  createdb -h /tmp -p 5434 of_restore_test
  pg_restore -h /tmp -p 5434 -d of_restore_test --no-owner /tmp/ofb/db.dump
  psql -h /tmp -p 5434 -d of_restore_test -tA -F ' ' -f deploy/macos/table-counts.sql | diff - /tmp/ofb/counts.txt && echo совпало
  dropdb -h /tmp -p 5434 of_restore_test; rm -rf /tmp/ofb
  ```
  `dropdb` удаляет только тестовую `of_restore_test`; последняя строка обязательна — в `/tmp/ofb` распакованные секреты.

## 10. Готово, когда

- [ ] Хаб открывается по HTTPS с телефона вне дома, вход работает.
- [ ] Число строк всех таблиц на Mac совпало с ПК.
- [ ] Ночной синк Ozon прошёл сам: в логе `ozon-sync-<дата>.log` все стейджи ok; синк на Pi выключен.
- [ ] Ночной бэкап есть, его копия на втором носителе, восстановление проверено.
- [ ] Mac пережил перезагрузку (`fdesetup authrestart`) и закрытую крышку: службы поднялись сами.
- [ ] `docs/SERVER.md` описывает Mac, секреты — в `SERVER.local.md`.

Сразу после этого — **порция 0** слоя метрик (`docs/METRICS_LAYER_DESIGN.md` §11, диагностика на живой базе).

## 11. Решения, которые нужны от владельца

| Вопрос | Рекомендация | Почему |
|---|---|---|
| FileVault | включить | ноутбук могут унести; на диске `.env.production` с ключами, которые расшифровывают доступы Ozon. Цена: после внезапной перезагрузки службы ждут ввода пароля у экрана (запланированные — через `fdesetup authrestart`). Батарея делает внезапные перезагрузки редкими |
| Доступ | Tailscale (`HUB_PLAN.md` §8.5) | HTTPS без своего домена и сертификатов, ничего не открывается наружу, работает на телефоне |
| Вторая копия бэкапа | внешний диск, подключённый к Mac | без участия ПК; выгрузка на ПК — запасной вариант |

## 12. Грабли (перенесены с Pi и новые для macOS)

| # | Грабля | Что делать |
|---|---|---|
| 1 | `.env.local` в прод-каталоге молча перебивает `.env.production` | его там быть не должно; `of-run.sh` и `deploy.sh` отказываются стартовать |
| 2 | Копия `.env.example` в прод включает `NODE_ENV=development` | `.env.production` собирает `import-on-mac.sh`, `NODE_ENV` задаётся явно |
| 3 | По HTTP вход невозможен (cookie `secure`) | только через `tailscale serve` |
| 4 | `NEXT_PUBLIC_*` вшиваются на сборке | `deploy.sh` грузит окружение перед `pnpm build` |
| 5 | launchd даёт минимальный `PATH` | абсолютные пути в `lib.sh`; ничего не рассчитывает на `~/.zshrc` |
| 6 | `pnpm db:push` сносит HNSW/FTS/trgm-индексы | на проде запрещён навсегда, только `db:migrate` по `of-db-migrate` |
| 7 | Ротация ключей шифрования ломает доступы в базе | ключи переносятся как есть; ротация — `pnpm admin:reencrypt-secrets` |
| 8 | Два синка одного магазина (Pi + Mac) делят лимит Ozon | выключить синк на Pi до первой ночи на Mac |
| 9 | `node_modules` и `.next` не переносимы между ОС | на Mac только `pnpm install` + `pnpm build`, никакого копирования |
| 10 | Задания по календарю не догоняются после выключения | не выключать Mac; пропуск виден по отсутствию суточного лога |
| 11 | Управляющие символы в скриптах (сырой CR, NUL) | только эскейпами; проверка `grep -c $'\r'` по `deploy/macos` |
