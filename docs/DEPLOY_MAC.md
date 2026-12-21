# DEPLOY_MAC.md — прод-сервер на Mac: паспорт, деплой, перенос базы

> **Единственная точка правды о проде** (с 2026-12-09, v0.59.0). Описывает то, что реально работает на сервере; при расхождении с живым сервером — правится этот файл.
> Рутина обновления — скил `.claude/skills/of-deploy-mac/SKILL.md`; скрипты — `deploy/macos/` (обзор — `deploy/macos/README.md`).
> Секретов здесь нет: пароли и ключи — в `SERVER.local.md` в прод-каталоге (вне git, маска `*.local.md`).

## 0. Состояние на 2026-12-21

- Основная база находится на Mac. [Вход](https://of-server.local/login) и [Ozon](https://of-server.local/app/marketplaces/ozon) доступны в домашней сети. Действуют учётные записи с ПК. Доступ из интернета не настраивали.
- Агент с ПК подключается командой `ssh of-server`. Обычное обновление описано в §4. Повторять перенос из §5 нельзя, в основной базе уже есть рабочие данные.
- На Mac проверены API Ozon Seller и Performance. Синхронизацию запускаем только на Mac. Копия на ПК осталась на схеме 0016.
- Проверены ежедневная резервная копия и повторная полная загрузка Ozon после сбоя отчётов. Следующий плановый запуск проверяйте по дате, результату этапов и коду завершения. Ещё нужно выбрать второй носитель и способ хранения ключа шифрования бэкапов (раздел 6).
- Для [остатков Restoremind](RESTOREMIND_STOCK.md) используется отдельный агент `site-stock`. Привязка организации и ключ чтения находятся вне Git. Приложение не запускает SSH. При восстановлении доступ к источнику проверяется отдельно.

## 1. Схема

```
ПК, ноутбук ──HTTPS :443──> Caddy (Docker, openfinance-caddy, внутренний CA)
                                └─> next start 0.0.0.0:3000 (launchd local.openfinance.app, ОДИН процесс)
                                       └─> Postgres 16 + pgvector (Docker, openfinance-postgres, 127.0.0.1:5434)
launchd local.openfinance.ozon-sync ──> синк Ozon раз в сутки после 05:00 МСК
launchd local.openfinance.backup    ──> бэкап раз в сутки после 04:00 МСК
launchd local.openfinance.awake     ──> caffeinate -s (не засыпать на питании от сети)
агент ПК/ноутбука ──git push──> GitHub ──ssh …/deploy.sh──> git pull → build → рестарт
```

## 2. Паспорт

| Что | Значение |
|---|---|
| Машина | MacBook Pro M3 Pro, macOS 27, пользователь `firay`; крышка закрыта, питание от сети |
| Сеть | `of-server.local` (mDNS), `192.168.31.55` (Wi-Fi `en0`), только домашняя сеть, на роутере ничего не проброшено |
| Вход в приложение | `https://of-server.local` или `https://192.168.31.55` |
| SSH | `ssh firay@of-server.local` (вход по ключу — §3) |
| Прод-каталог | `~/srv/open-finance` — чистый клон, код приходит только `git pull` |
| Окружение прода | `~/srv/open-finance/.env.production` (600, вне git); `SERVER.local.md` рядом |
| База | Docker-контейнер `openfinance-postgres` (`pgvector/pgvector:pg16`), `127.0.0.1:5434`, база `openfinance`, роль `openfinance_user` (её пароль — в `.env.production`) |
| Контейнеры | compose-проект `openfinance-server`: `deploy/macos/docker-compose.server.yml` |
| Тома Docker | `openfinance-server_pgdata` (база), `openfinance-server_caddy_data` (CA и сертификаты) |
| HTTPS | Caddy, `deploy/macos/Caddyfile`, корневой сертификат для клиентов — `~/.openfinance/of-server-root-ca.crt` |
| Службы | LaunchAgents `~/Library/LaunchAgents/local.openfinance.{app,ozon-sync,backup,awake}.plist` и дополнительный `local.openfinance.site-stock.plist` (рендерит `install.sh` из `deploy/macos/launchd/`) |
| Логи | `~/Library/Logs/open-finance/<служба>-ГГГГММДД.log` (14 дней, не больше 1 ГБ); ранние ошибки launchd — `launchd-<служба>.err` |
| Логи Docker | У каждого контейнера до пяти файлов по 20 МБ. При изменении лимитов проверить тома и бэкап до деплоя. Compose при обновлении пересоздаст контейнеры с прежними именованными томами. |
| Бэкапы | `~/of-backups/of-backup-*.tar[.gpg]`, 14 последних |
| Состояние | `~/.openfinance/`: отметки `ozon-sync.last`, `ozon-sync.attempts`, `backup.last`, блокировка деплоя, spool Xray |
| Бизнес-файлы | `~/of-private` — клон приватного `Braintfy/open-finance-private` (700) |
| Node, pnpm | Volta (`~/.volta/bin`), Node 22 |
| Часовой пояс | системный пояс Mac не важен: службы и Postgres работают с `TZ=Europe/Moscow`, расписания считаются по московскому часу |

**Почему так, а не Homebrew + LaunchDaemons + Tailscale** (вариант 2026-11-22, остаётся опцией, §9):
- Postgres в Docker и LaunchAgents пользователя работают без `sudo` и прошли 10 дней на этом Mac без сбоев. Цена — службы стартуют после входа пользователя: **автовход включён**, FileVault выключен, поэтому после перезагрузки сервер поднимается сам.
- Caddy с внутренним CA даёт HTTPS в домашней сети без аккаунтов и внешних сервисов. Прод-cookie `secure`, по HTTP вход невозможен. Доступ вне дома (телефон) — Tailscale, опция §9.1.

## 3. SSH для агентов с других машин

На ПК проверен вход по ключу. Для каждой новой машины один раз добавьте её открытый ключ. Пароль пользователя Mac владелец вводит в приглашении SSH.

**Windows-ПК (PowerShell):**
```powershell
$key = "$env:USERPROFILE\.ssh\id_ed25519"
if (!(Test-Path $key) -and !(Test-Path "$key.pub")) {
  $empty = if ($PSVersionTable.PSVersion -ge [version]'7.3' -and $PSNativeCommandArgumentPassing -ne 'Legacy') { '' } else { '""' }
  ssh-keygen -t ed25519 -f $key -N $empty -C "$env:COMPUTERNAME"
}
Get-Content "$key.pub" | ssh firay@of-server.local "umask 077 && mkdir -p ~/.ssh && chmod 700 ~/.ssh && tr -d '\r' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```
**Ноутбук (macOS):**
```bash
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N '' -C "$(hostname -s)"
ssh-copy-id -i ~/.ssh/id_ed25519.pub firay@of-server.local
```
Короткое имя `of-server` (им пользуются скил `of-deploy-mac` и примеры ниже) — в `~/.ssh/config` (на Windows — `%USERPROFILE%\.ssh\config`):
```
Host of-server
  HostName of-server.local
  User firay
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
```
Если Windows не находит `of-server.local` (mDNS) — `HostName 192.168.31.55`. Проверка: `ssh of-server 'echo ok'` без пароля. Без этой записи везде вместо `of-server` — `firay@of-server.local`.

**Отключить вход по паролю** — только владелец и только когда ключи всех машин проверены: `sudo bash ~/srv/open-finance/deploy/macos/ssh-keys-only.sh` (скрипт сам откажется, если `authorized_keys` пуст). Вернуть — `sudo rm /etc/ssh/sshd_config.d/000-of-keys-only.conf && sudo launchctl kickstart -k system/com.openssh.sshd`.

## 4. Деплой (рутина)

Код попадает на прод только через GitHub. С любой машины:
```bash
git push origin main
ssh of-server 'bash ~/srv/open-finance/deploy/macos/deploy.sh'
```
`deploy.sh`: блокировка от параллельного деплоя → ждёт базу → `git fetch` → **гейт миграций до pull** → проверка, что синк Ozon не идёт → `git pull --ff-only` → `pnpm install --frozen-lockfile` → остановка приложения → `pnpm build` с окружением прода (`NEXT_PUBLIC_*` вшиваются здесь) → `install.sh` (обновит изменившиеся plist-ы, поднимет контейнеры) → старт → `/api/health` (`db ok`, версия = `CHANGELOG.md`) и `https://localhost/login` → 200. Повторный запуск безопасен.

| Флаг / код | Значение |
|---|---|
| код 3 | в `origin/main` есть неприменённые миграции; **ничего не изменено** (код, сборка и база прежние) |
| `--migrate` | то же с миграциями: бэкап → `pnpm db:migrate` → `drizzle/init/02-vector-indexes.sql` → рестарт. **Только после «да» владельца** (жёсткое правило; механика — скил `of-db-migrate`) |
| `--restart-only` | только рестарт приложения и health |
| `--during-sync` | не ждать окончания синка Ozon (рестарт рвёт job) |

Приложение во время сборки остановлено (2–4 минуты). Упавшая сборка оставляет его остановленным — починить и повторить `deploy.sh`; откат — скил `of-deploy-mac` §4.

После изменения настроек ротации проверить их у обоих запущенных контейнеров. Один лишь `docker restart` их не меняет.

```bash
(
for c in openfinance-caddy openfinance-postgres; do
  actual="$(docker inspect -f '{{.HostConfig.LogConfig.Type}} {{index .HostConfig.LogConfig.Config "max-size"}} {{index .HostConfig.LogConfig.Config "max-file"}}' "$c")"
  [ "$actual" = "json-file 20m 5" ] || { echo "Проверьте ротацию $c"; exit 1; }
done
)
```

**Управление и логи** (на сервере; с другой машины — через `ssh of-server '…'`):
```bash
cd ~/srv/open-finance
bash deploy/macos/install.sh                 # состояние служб; вернуть снятые (идемпотентно)
bash deploy/macos/install.sh --restart       # то же + рестарт приложения
launchctl kickstart -k gui/$(id -u)/local.openfinance.app
tail -f ~/Library/Logs/open-finance/app-$(date +%Y%m%d).log
ls -lt ~/Library/Logs/open-finance | head
docker ps --filter name=openfinance
docker exec -it openfinance-postgres psql -U openfinance_user -d openfinance
docker restart openfinance-caddy             # после правки Caddyfile — обязательно (bind mount держит старый inode)
```
Один процесс приложения: лимиты Ozon, rate-limit и кэши живут в памяти. `KeepAlive` поднимает упавший процесс не чаще раза в 30 с; перед стартом `of-run.sh app` ждёт Docker Desktop (до 10 минут, при необходимости сам его запускает) и `pg_isready`.

## 5. Перенос базы с ПК

**Переезд завершён.** На сервере сначала проверили `import-on-mac.sh --check-target` и сделали бэкап начальной установки. Дамп ПК передали по SSH вместе с контрольными суммами, числом строк и двумя ключами шифрования интеграций. Настройки сервера и секрет сессий сохранили. Восстановили отдельную базу одной транзакцией, сверили число строк всех таблиц, сняли бэкап и с согласия владельца применили 0017 к копии. Перед переключением сравнили столбцы, индексы и ограничения. После остановки приложения и синка переименовали обе базы в одной транзакции. Прежняя установка сохранена отдельно.

**Далее описан старый способ для новой пустой установки.** Перед его применением сверить миграции источника с журналом кода. Если источник отстаёт, сначала довести отдельную копию до нужной схемы по согласованию с владельцем. Синк на старой схеме опасен для уже загруженных отчётов.

Секреты и база **в git не попадают никогда** (репозиторий и любая его ветка публичны). Переносим пакетом по SSH внутри домашней сети. Нужен ключ ПК на сервере (§3).

**На ПК** (Docker Desktop запущен, контейнер базы поднят, синк не идёт):
```powershell
powershell -ExecutionPolicy Bypass -File deploy\macos\export-from-pc.ps1 -MacHost firay@of-server.local
```
База на ПК называется иначе (например, `openfinance_dev`) — добавить `-Db <имя>`. Скрипт делает свежий `pg_dump`, считает строки в каждой таблице, кладёт `.env.local` (в нём `MARKETPLACE_SECRET_KEY` и `INBOX_SECRET_KEY` — без них ключи Ozon в базе не расшифруются), `SERVER.local.md`, `.local/private` (если это не git-клон), sha256 и отправляет в `~/of-transfer/<метка>` на сервере.

**На сервере** (или с ПК через `ssh of-server '…'`):
```bash
bash ~/srv/open-finance/deploy/macos/import-on-mac.sh ~/of-transfer/<метка> --replace-empty-prod
```
Что делает: sha256 → проверяет, что в текущей базе **нет данных** (не больше одного пользователя и арендатора, 0 аккаунтов маркетплейсов, остальные таблицы пусты; иначе отказ) → полный бэкап текущей базы → останавливает приложение и синк → пересоздаёт базу `openfinance` в контейнере, ставит расширения → `pg_restore` → **сверяет число строк каждой таблицы с ПК** → собирает `.env.production`: всё с ПК (ключи шифрования, AI-ключи), кроме настроек сервера (`DATABASE_URL`, `POSTGRES_*`, `APP_URL`, `NEXTAUTH_URL`, `FEATURE_*`, `TZ`, `NODE_ENV`, `XRAY_SPOOL_PATH`, `OF_*` — остаются серверные; прежний файл — рядом, `.env.production.before-import-*`) → `SERVER.local.md` с ПК кладёт как `SERVER-pc.local.md` → запускает службы, health.

После импорта:
1. Если база с ПК отстаёт по миграциям, скрипт это напишет — `bash deploy/macos/deploy.sh --migrate` после «да» владельца.
2. Вход — учётками с ПК (администратор свежей установки заменён).
3. Удалить пакет на обеих машинах (`~/of-transfer/<метка>` и `.local\mac-transfer\<метка>`) — в нём секреты.
4. Запускайте синхронизацию Ozon только на Mac. Другие копии приложения расходуют тот же лимит запросов магазина.
5. Порция 0 слоя метрик (`docs/METRICS_LAYER_DESIGN.md` §11) — диагностика на живой базе.

Сервер без `.env.production` (новый Mac, режим Homebrew) — `--url https://<адрес>` вместо `--replace-empty-prod`; в режиме Docker файл нужен заранее (пароль контейнера).

## 6. Бэкап

Раз в сутки после 04:00 МСК: launchd будит `of-run.sh backup` каждый час в :15, архив делается один раз в сутки (отметка `~/.openfinance/backup.last`), неудача — повтор через час, пропуск после выключения догоняется. Руками: `bash deploy/macos/of-backup.sh`.

Архив `~/of-backups/of-backup-<дата>.tar`: `db.dump` (`pg_dump -Fc`, проверен `pg_restore --list`), `secrets.tgz` (`.env.production`, `SERVER.local.md`, CA Caddy), `counts.txt` (число строк каждой таблицы), `config.tgz` (plist-ы), `MANIFEST` (версия, коммит, миграции, sha256). Хранятся 14 последних.

- **Шифрование:** парольная фраза в `~/.of-backup-pass` (600) и копией в `SERVER.local.md` → архивы `*.tar.gpg` (gpg уже стоит). Пока не включено.
- **Вторая копия обязательна:** `OF_BACKUP_MIRROR=/Volumes/<диск>/of-backups` строкой в `.env.production` (внешний диск) или регулярный `scp of-server:of-backups/… .` на ПК. Не в облачные папки — внутри секреты. Пока не настроено.
- **Проверка восстановлением** — после переноса базы и раз в месяц:
  ```bash
  mkdir /tmp/ofb && tar -xf ~/of-backups/of-backup-<дата>.tar -C /tmp/ofb
  (cd /tmp/ofb && sed -n '/--- sha256/,$p' MANIFEST | tail -n +2 | shasum -a 256 -c -)
  docker exec openfinance-postgres createdb -U openfinance_user of_restore_test
  docker exec -i openfinance-postgres pg_restore -U openfinance_user -d of_restore_test --no-owner < /tmp/ofb/db.dump
  docker exec -i openfinance-postgres psql -U openfinance_user -d of_restore_test -tA -F ' ' \
    < ~/srv/open-finance/deploy/macos/table-counts.sql | diff - /tmp/ofb/counts.txt && echo совпало
  docker exec openfinance-postgres dropdb -U openfinance_user of_restore_test; rm -rf /tmp/ofb
  ```
  `dropdb` удаляет только тестовую `of_restore_test`; последняя строка обязательна — в `/tmp/ofb` распакованные секреты.
- **Восстановление** (новый Mac или потерянный том): код из git (§10) → `.env.production` и `SERVER.local.md` из `secrets.tgz` (ключи — как есть) → `bash deploy/macos/install.sh` → `docker exec -i openfinance-postgres pg_restore -U openfinance_user -d openfinance --clean --if-exists --no-owner < db.dump` → `bash deploy/macos/deploy.sh`. Миграции после восстановления не нужны: дамп несёт схему и журнал Drizzle. CA Caddy из `secrets.tgz/caddy-ca` вернуть в том `caddy_data` (`/data/caddy/pki/authorities/local`), чтобы не ставить сертификат клиентам заново.

## 7. HTTPS в домашней сети (Caddy)

Сессионная cookie в проде `secure`: по `http://of-server.local:3000` страница откроется, но вход зациклится. Рабочий вход — только `https://`.

Caddy (`caddy:2-alpine`) выпускает сертификат на `of-server.local`, `192.168.31.55` и `localhost` от своего корневого CA (срок — до 2036 г.); HTTP :80 перенаправляет на HTTPS; буферизация выключена (стриминг AI), таймауты 300 с, тело до 25 МБ, клиентские `X-User-*`/`X-Tenant-Id` срезаются.

**Корневой сертификат — один раз на каждое устройство.** Забрать: `scp of-server:.openfinance/of-server-root-ca.crt .`; сверить отпечаток с сервером: `openssl x509 -in ~/.openfinance/of-server-root-ca.crt -noout -fingerprint -sha256`.
- **Windows.** Для своего пользователя выполните `certutil -user -addstore Root of-server-root-ca.crt` и подтвердите установку проверенного сертификата. При необходимости перезапустите браузер.
- **macOS:** `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain of-server-root-ca.crt`.
- Нет mDNS — `https://192.168.31.55` или строка `192.168.31.55 of-server.local` в `C:\Windows\System32\drivers\etc\hosts`.

Ограничение: через проброс портов Docker Desktop приложение видит адрес шлюза Docker, а не клиента, поэтому per-IP rate-limit считает все устройства одним клиентом. Для приватного хаба допустимо.

Для проверки без учётных данных запустите на Mac `bash deploy/macos/check-https.sh`. Скрипт доверяет локальному CA, проверяет адрес входа с параметром `next` и ответ 200. С ПК откройте прямую ссылку на Ozon без сессии. Имя сервера или IP должны остаться в адресной строке. Внутренние редиректы Next на вход и сводную Caddy переводит в относительные пути.

## 8. Синк Ozon

Планировщик проверяет задачу в 45 минут каждого часа. С 05:45 МСК `of-run.sh ozon-sync` запускает `--strict --take-over-stale`. Отметка `~/.openfinance/ozon-sync.last` пишется при успехе. Частичная загрузка и ошибки после старта учитываются в `ozon-sync.attempts`, максимум три попытки в сутки. Если все магазины заняты или CLI вернул код 2 до запуска, следующий час доступен без расхода попытки. После 58 минут не начинаем новые этапы, через час срабатывает ограничение процесса. Ручной `--now` не меняет отметки планировщика. `status.sh` проверяет дату последней ожидаемой загрузки и счётчик неудачных попыток. Во время деплоя загрузка откладывается. См. [коды и диагностику](../deploy/ozon-sync/README.md).

```bash
bash deploy/macos/of-run.sh ozon-sync --recover-daily    # после исправления причины трёх сбоев за день, полный повтор с отметкой при успехе
bash deploy/macos/of-run.sh ozon-sync --now              # сейчас, без проверки времени
bash deploy/macos/of-run.sh ozon-sync --now --dry-run    # план без записи
tail -f ~/Library/Logs/open-finance/ozon-sync-$(date +%Y%m%d).log
```

## 9. Опции (не включены)

### 9.1. Tailscale — доступ с телефона и вне дома

Рекомендация `HUB_PLAN.md` §8.5, ждёт решения владельца. Нужны вход в аккаунт Tailscale и `sudo` — делает владелец:
```bash
/opt/homebrew/bin/brew install tailscale
sudo /opt/homebrew/bin/brew services start tailscale     # демон при загрузке
sudo tailscale up --hostname=of-server                   # откроет вход в аккаунт в браузере
tailscale serve --bg --https=443 http://127.0.0.1:3000
tailscale serve status
```
В админке Tailscale включить MagicDNS и HTTPS-сертификаты. Адрес — `https://of-server.<tailnet>.ts.net`; если он становится основным — `APP_URL` и `NEXTAUTH_URL` в `.env.production`, затем `deploy.sh`. Funnel не включать. Совместная работа с Caddy на :443 не проверялась: при конфликте Caddy можно оставить на LAN-адресах, а Tailscale — на своём.

### 9.2. Homebrew Postgres + LaunchDaemons — старт без входа в систему

Нужно, только если откажутся от автовхода (например, включат FileVault). Скрипты готовы (`OF_DB_MODE=brew`, `of-run.sh postgres`, `install.sh --system`), **на этом Mac не проверялось**:
1. `brew install postgresql@16` (arm64-Homebrew `/opt/homebrew`), pgvector из исходников (`make PG_CONFIG=/opt/homebrew/opt/postgresql@16/bin/pg_config && make install`).
2. Бэкап (§6) → `brew services stop postgresql@16` → в `.env.production`: `OF_DB_MODE=brew`, `OF_HTTPS=none`, новый `DATABASE_URL` → восстановить `db.dump` в кластер Homebrew (`createdb -h /tmp -p 5434 openfinance`, `pg_restore`).
3. `bash deploy/macos/install.sh --uninstall` → `sudo bash deploy/macos/install.sh --system` → Tailscale (§9.1) для HTTPS.

## 10. Установка с нуля (новый Mac)

1. Настройки macOS (§11). Docker Desktop, Volta (`volta install node@22 pnpm`), `xcode-select --install`.
2. `git clone https://github.com/Braintfy/open-finance.git ~/srv/open-finance`; `gh auth login` и `git clone https://github.com/Braintfy/open-finance-private.git ~/of-private && chmod 700 ~/of-private`.
3. `.env.production` (600): из бэкапа (`secrets.tgz`) либо по образцу `.env.example` с `NODE_ENV=production`, `POSTGRES_DB/USER/PASSWORD`, `DATABASE_URL=postgresql://openfinance_user:<пароль>@127.0.0.1:5434/openfinance`, `APP_URL`/`NEXTAUTH_URL=https://of-server.local`, новыми `NEXTAUTH_SECRET`; ключи `MARKETPLACE_SECRET_KEY`/`INBOX_SECRET_KEY` — с машины, откуда придёт база.
4. `bash deploy/macos/install.sh` (контейнеры и службы) → `bash deploy/macos/deploy.sh --migrate` (на пустой базе — схема с нуля).
5. База: перенос (§5) или восстановление (§6). Только пустая установка без переноса — администратор: `(cd ~/srv/open-finance && . deploy/macos/lib.sh && of_load_env && SEED_ADMIN_EMAIL=<email> SEED_ADMIN_PASSWORD=<пароль> pnpm db:seed)`.
6. Корневой сертификат Caddy клиентам (§7).

## 11. macOS как сервер

Уже настроено: имя `of-server`, **автовход пользователя `firay`** (службы — LaunchAgents, живут в его сессии), FileVault выключен, сон выключен (`pmset`: `SleepDisabled 1`, `sleep 0`) плюс `local.openfinance.awake`, Docker Desktop стартует при входе, Удалённый вход (SSH) и Общий экран включены.
- **Обновления macOS** — ставить вручную: перезагрузка останавливает сервер на несколько минут (автовход → Docker Desktop → службы поднимаются сами).
- **Файрвол macOS** разрешает входящие для `node` (порт 3000) и `com.docker.backend` (443/80).
- Системный пояс Mac — не московский; это не важно (§2), менять не нужно.

## 12. Грабли

| # | Грабля | Что делать |
|---|---|---|
| 1 | `.env.local` в прод-каталоге молча перебивает `.env.production` (Next.js и CLI-скрипты читают его) | его там быть не должно; `of-run.sh`, `deploy.sh`, `install.sh` отказываются работать |
| 2 | По HTTP вход невозможен (cookie `secure`) | только `https://` через Caddy (или Tailscale) |
| 3 | `NEXT_PUBLIC_*` вшиваются на сборке | `deploy.sh` грузит окружение перед `pnpm build` |
| 4 | `NODE_ENV=production` в окружении `pnpm install` выкидывает devDependencies — сборка падает | `deploy.sh` ставит зависимости без него |
| 5 | launchd даёт минимальный `PATH` и системный пояс | `lib.sh` задаёт PATH (Volta, Docker CLI) и `TZ=Europe/Moscow`; расписания — по московскому часу внутри `of-run.sh`, а не `StartCalendarInterval` с часом |
| 6 | `pnpm db:push` сносит HNSW/FTS/trgm-индексы | на проде запрещён навсегда, только `deploy.sh --migrate` |
| 7 | Ротация ключей шифрования ломает доступы в базе | ключи переносятся как есть; ротация — `pnpm admin:reencrypt-secrets` |
| 8 | Новый код на старой схеме: синк Ozon запускает `tsx` прямо из исходников | гейт миграций в `deploy.sh` стоит до `git pull` |
| 9 | `next build` перезаписывает `.next` под живым процессом | `deploy.sh` останавливает приложение на время сборки |
| 10 | `https://192.168.31.55` обрывался на рукопожатии (вход по IP без SNI) | `default_sni 192.168.31.55` в `Caddyfile` |
| 11 | После правки `Caddyfile` Caddy видит старый файл (редактор пишет через rename) | `docker restart openfinance-caddy` |
| 12 | `pg_isready` в контейнере «готов» на пустом томе до конца initdb | проверка через `-h 127.0.0.1` |
| 13 | `ls маска1 маска2` в ротации бэкапа при `pipefail` ронял скрипт после создания архива | обход масок `for` + `[ -f ]` |
| 14 | Два синка одного магазина делят лимит Ozon | синк только на сервере |
| 15 | `node_modules` и `.next` не переносимы между ОС | на Mac только `pnpm install` + `pnpm build` |
| 16 | Управляющие символы в скриптах (CR, NUL) | только эскейпами; проверка `grep -c $'\r' deploy/macos/*` |
| 17 | Вход работает, закладка Ozon ведёт на `localhost:3000` | Проверять полный адрес из `Location` командой `bash deploy/macos/check-https.sh` |

Проверять скрипты launchd из чистого окружения (`env -i HOME=$HOME /bin/bash deploy/macos/of-run.sh …`) и через `launchctl kickstart`, а не только из своего терминала.

## 13. Что проверено

Проверено на сервере: `deploy.sh --migrate` целиком (бэкап → миграции 0016–0017 → векторные индексы → сборка → службы → health `db ok` → `https://localhost/login` 200); переключение со старых агентов `ru.openfinance.*` и пересоздание контейнеров с сохранением томов и CA Caddy; `install.sh` повторно (без изменений); `deploy.sh --restart-only` и обычный `deploy.sh` **по SSH**; бэкап через `launchctl kickstart` и восстановление архива в тестовую базу с совпадением числа строк; отказ бэкапа не ставит отметку дня; `of-run.sh ozon-sync` из чистого окружения (`env -i`; Ozon не подключён — «нечего синхронизировать»); HTTPS на `of-server.local`, `192.168.31.55`, `localhost` с проверкой цепочки по корневому CA, редирект с HTTP; `import-on-mac.sh --check-target` на живой базе (можно заменить) и на копии с лишним арендатором (отказ); `bash -n` всех скриптов системным bash 3.2.

20.12.2026 с ПК проверены SSH по ключу, цепочка HTTPS, вход с рабочей учётной записью, разделы интеграций и Ozon, получение товаров и рекламных кампаний с Mac.

Ещё не проверены перенос штатной парой скриптов от начала до конца, Tailscale, режим Homebrew + LaunchDaemons, шифрование и вторая копия бэкапа, перезагрузка Mac с новыми службами.

## 14. Решения владельца

| Вопрос | Рекомендация |
|---|---|
| Доступ вне дома | Tailscale (§9.1) |
| Вторая копия бэкапа | внешний диск, `OF_BACKUP_MIRROR` |
| Шифрование бэкапа | включить: `~/.of-backup-pass` |
| Вход по SSH только по ключу | после добавления ключей ПК и ноутбука — `ssh-keys-only.sh` (§3) |
