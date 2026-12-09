#!/bin/bash
# PURPOSE: Общие функции скриптов прод-сервера Open Finance на macOS: пути, PATH для
# launchd, загрузка .env.production без eval, суточные логи, доступ к базе в двух режимах
# (Postgres в Docker — канон; Postgres из Homebrew — опция), управление службами launchd.
# Подключается через `. deploy/macos/lib.sh`. Канон — docs/DEPLOY_MAC.md.
#
# Совместимость: системный /bin/bash на macOS — версия 3.2. Никаких
# ассоциативных массивов, ${var,,}, printf '%(...)T', mapfile и "${arr[@]}" пустых массивов при set -u.

OF_APP_DIR="${OF_APP_DIR:-$HOME/srv/open-finance}"
OF_ENV_FILE="${OF_ENV_FILE:-$OF_APP_DIR/.env.production}"
OF_LOG_DIR="${OF_LOG_DIR:-$HOME/Library/Logs/open-finance}"
OF_STATE_DIR="${OF_STATE_DIR:-$HOME/.openfinance}"
OF_BACKUP_DIR="${OF_BACKUP_DIR:-$HOME/of-backups}"
OF_COMPOSE_FILE="$OF_APP_DIR/deploy/macos/docker-compose.server.yml"
OF_LABEL_PREFIX="local.openfinance"
OF_PORT="${OF_PORT:-3000}"

# База. Режим docker (канон): контейнер openfinance-postgres, учётка POSTGRES_* из
# .env.production. Режим brew (опция, docs/DEPLOY_MAC.md §9): кластер Homebrew, сокет /tmp.
# Режим задаётся строкой OF_DB_MODE=brew в .env.production; читается в момент вызова.
OF_PG_CONTAINER="openfinance-postgres"
OF_CADDY_CONTAINER="openfinance-caddy"
OF_PG_DB="${OF_PG_DB:-openfinance}"
OF_PG_PORT="${OF_PG_PORT:-5434}"
OF_BREW="${OF_BREW:-/opt/homebrew}"
OF_PG_VERSION="${OF_PG_VERSION:-16}"
OF_PG_BIN="$OF_BREW/opt/postgresql@$OF_PG_VERSION/bin"
OF_PG_DATA="${OF_PG_DATA:-$OF_BREW/var/postgresql@$OF_PG_VERSION}"
OF_PG_APP_USER="${OF_PG_APP_USER:-openfinance_user}"

# launchd запускает задания с минимальным PATH (/usr/bin:/bin:/usr/sbin:/sbin).
# Node и pnpm — из Volta (как на этом сервере), иначе keg-only node@22 из Homebrew.
# /usr/local/bin — CLI Docker Desktop и gpg; $OF_BREW/bin — arm64-Homebrew.
export VOLTA_HOME="${VOLTA_HOME:-$HOME/.volta}"
if [ -x "$VOLTA_HOME/bin/node" ]; then OF_NODE_PATH="$VOLTA_HOME/bin"; else OF_NODE_PATH="$OF_BREW/opt/node@22/bin"; fi
export PATH="$OF_NODE_PATH:$OF_PG_BIN:$OF_BREW/bin:$OF_BREW/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# Процессы приложения и расписания живут по Москве; системный пояс Mac может быть любым.
export TZ="Europe/Moscow"
export LANG="${LANG:-en_US.UTF-8}"

# Внутри суточного лога службы время ставит of_log_sink — второй отметки не нужно.
of_log() { if [ -n "${OF_IN_SINK:-}" ]; then echo "$*"; else printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; fi; }
of_die() { echo "✗ $*" >&2; exit 1; }

# Загрузка KEY=VALUE без исполнения содержимого файла: `. .env` выполнил бы
# любую строку, а значения с пробелами или `$` ломались бы молча.
# Снимает CR (файл мог прийти с Windows) и парные кавычки вокруг значения.
# Уже заданные переменные НЕ перетираются — как dotenv в scripts/*.ts.
of_load_env() {
  local file="${1:-$OF_ENV_FILE}" line key val
  [ -r "$file" ] || of_die "нет файла окружения $file"
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|\#*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    key="${key#export }"
    case "$key" in ''|*[!A-Za-z0-9_]*) continue ;; esac
    if [ "${#val}" -ge 2 ]; then
      case "$val" in
        \"*\") val="${val:1:${#val}-2}" ;;
        \'*\') val="${val:1:${#val}-2}" ;;
      esac
    fi
    if [ -z "${!key+x}" ]; then export "$key=$val"; fi
  done < "$file"
}

# Одно значение из .env.production без экспорта всего файла (deploy.sh не может
# держать NODE_ENV=production в окружении pnpm install — пропали бы devDependencies).
of_env_get() {
  local key="$1" file="${2:-$OF_ENV_FILE}" line val=""
  [ -r "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in "$key="*|"export $key="*) val="${line#*=}" ;; esac
  done < "$file"
  case "$val" in \"*\"|\'*\') [ "${#val}" -ge 2 ] && val="${val:1:${#val}-2}" ;; esac
  printf '%s' "$val"
}

of_db_mode() { local m="${OF_DB_MODE:-$(of_env_get OF_DB_MODE)}"; echo "${m:-docker}"; }
# HTTPS в LAN: caddy (канон) | none (например, только Tailscale serve).
of_https_mode() { local m="${OF_HTTPS:-$(of_env_get OF_HTTPS)}"; echo "${m:-caddy}"; }
of_pg_user() { local u="${POSTGRES_USER:-$(of_env_get POSTGRES_USER)}"; echo "${u:-$OF_PG_APP_USER}"; }

# Пишет stdin в $OF_LOG_DIR/<имя>-ГГГГММДД.log с отметкой времени на строке.
# Новый файл на каждые сутки = ротация без newsyslog: launchd держит открытый
# дескриптор, и переименование файла извне ничего бы не дало.
of_log_sink() {
  local name="$1" line
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$line" >> "$OF_LOG_DIR/$name-$(date +%Y%m%d).log"
  done
}

# Правило владельца: не больше 14 дней и 1 ГБ на папку логов.
of_prune_logs() {
  mkdir -p "$OF_LOG_DIR"
  find "$OF_LOG_DIR" -type f -name '*.log' -mtime +14 -delete 2>/dev/null || true
  local kb oldest f
  kb="$(du -sk "$OF_LOG_DIR" 2>/dev/null | awk '{print $1}')"
  while [ "${kb:-0}" -gt 1048576 ]; do
    oldest="$(ls -1tr "$OF_LOG_DIR"/*.log 2>/dev/null | head -1 || true)"
    [ -n "$oldest" ] || break
    rm -f "$oldest"
    kb="$(du -sk "$OF_LOG_DIR" | awk '{print $1}')"
  done
  # Ранние ошибки launchd (до перенаправления в of_log_sink) — обычно пусто.
  for f in "$OF_LOG_DIR"/launchd-*.err; do
    [ -f "$f" ] || continue
    if [ "$(wc -c < "$f")" -gt 10485760 ]; then : > "$f"; fi
  done
}

# Сутки и час по Москве — для расписаний «раз в сутки после N:00 МСК».
of_msk_date() { TZ=Europe/Moscow date +%Y-%m-%d; }
of_msk_hour() { echo $((10#$(TZ=Europe/Moscow date +%H))); }

# ---------------------------------------------------------------- база и Docker

# Ждём Docker Desktop; если не отвечает — один раз просим его запуститься.
of_wait_docker() {
  local limit="${1:-300}" start=$SECONDS asked=0
  until docker info >/dev/null 2>&1; do
    if [ "$asked" -eq 0 ]; then
      of_log "Docker не отвечает — запускаю Docker Desktop и жду до ${limit} с"
      open -g -a Docker >/dev/null 2>&1 || true
      asked=1
    fi
    [ $((SECONDS - start)) -ge "$limit" ] && return 1
    sleep 5
  done
}

of_compose() {
  docker compose --env-file "$OF_ENV_FILE" -f "$OF_COMPOSE_FILE" --profile https "$@"
}

# Контейнеры сервера подняты? Если нет (удалили, новый Mac) — поднимаем нужные.
of_ensure_stack() {
  local want="" s running
  [ "$(of_db_mode)" = docker ] && want="postgres"
  [ "$(of_https_mode)" = caddy ] && want="$want caddy"
  [ -n "$want" ] || return 0
  for s in $want; do
    running="$(docker inspect -f '{{.State.Running}}' "openfinance-$s" 2>/dev/null || echo missing)"
    if [ "$running" != "true" ]; then
      of_log "контейнер openfinance-$s: $running — docker compose up -d$want"
      # shellcheck disable=SC2086
      of_compose up -d $want
      return
    fi
  done
}

# psql от имени суперпользователя базы. Аргументы — как у psql (-d, -tAc, -f …).
of_psql() {
  if [ "$(of_db_mode)" = brew ]; then
    "$OF_PG_BIN/psql" -h /tmp -p "$OF_PG_PORT" -v ON_ERROR_STOP=1 "$@"
  else
    docker exec -i "$OF_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -U "$(of_pg_user)" "$@"
  fi
}

# pg_dump -Fc базы $1 в stdout.
of_pg_dump() {
  if [ "$(of_db_mode)" = brew ]; then
    "$OF_PG_BIN/pg_dump" -h /tmp -p "$OF_PG_PORT" -d "$1" -Fc
  else
    docker exec "$OF_PG_CONTAINER" pg_dump -U "$(of_pg_user)" -d "$1" -Fc
  fi
}

# pg_restore, дамп — в stdin. Аргументы — как у pg_restore (--list, -d …).
of_pg_restore() {
  if [ "$(of_db_mode)" = brew ]; then
    "$OF_PG_BIN/pg_restore" -h /tmp -p "$OF_PG_PORT" "$@"
  else
    docker exec -i "$OF_PG_CONTAINER" pg_restore -U "$(of_pg_user)" "$@"
  fi
}

# Готовность Postgres. В Docker — через TCP внутри контейнера: временный сервер initdb
# на пустом томе слушает только сокет и иначе выглядел бы «готовым».
of_pg_ready() {
  if [ "$(of_db_mode)" = brew ]; then
    "$OF_PG_BIN/pg_isready" -q -h /tmp -p "$OF_PG_PORT"
  else
    docker exec "$OF_PG_CONTAINER" pg_isready -q -h 127.0.0.1 -U "$(of_pg_user)" -d "$OF_PG_DB"
  fi
}

# Дождаться базы (и Docker Desktop, если база в Docker). $1 — лимит в секундах.
of_wait_db() {
  local limit="${1:-300}" start=$SECONDS
  if [ "$(of_db_mode)" = docker ] || [ "$(of_https_mode)" = caddy ]; then
    of_wait_docker "$limit" || return 1
    of_ensure_stack
  fi
  until of_pg_ready >/dev/null 2>&1; do
    [ $((SECONDS - start)) -ge "$limit" ] && return 1
    sleep 3
  done
}

# Сколько миграций в журнале репозитория и сколько применено в базе.
of_migrations_repo() { grep -c '"tag"' "${1:-$OF_APP_DIR/drizzle/meta/_journal.json}"; }
of_migrations_applied() {
  of_psql -d "$OF_PG_DB" -tAc 'select count(*) from drizzle.__drizzle_migrations' 2>/dev/null | tr -d '[:space:]' || true
}

# ---------------------------------------------------------------- службы launchd

# Где установлены службы: LaunchAgents пользователя (канон) или LaunchDaemons (опция).
of_launchd_domain() {
  if [ -f "/Library/LaunchDaemons/$OF_LABEL_PREFIX.app.plist" ]; then echo system; else echo "gui/$(id -u)"; fi
}
of_launchd_plist() {
  if [ "$(of_launchd_domain)" = system ]; then echo "/Library/LaunchDaemons/$OF_LABEL_PREFIX.$1.plist"
  else echo "$HOME/Library/LaunchAgents/$OF_LABEL_PREFIX.$1.plist"; fi
}
of_launchctl() {
  if [ "$(of_launchd_domain)" = system ] && [ "$(id -u)" -ne 0 ]; then sudo launchctl "$@"; else launchctl "$@"; fi
}
of_service_loaded() { of_launchctl print "$(of_launchd_domain)/$OF_LABEL_PREFIX.$1" >/dev/null 2>&1; }
of_service_state() {
  of_launchctl print "$(of_launchd_domain)/$OF_LABEL_PREFIX.$1" 2>/dev/null \
    | awk -F'= ' '/^\tstate =/{s=$2} /^\tpid =/{p=$2} /last exit code =/{e=$2} END{printf "%s%s%s", (s?s:"не загружена"), (p?", pid "p:""), (e?", last exit "e:"")}'
}
# Остановить службу до следующего of_service_start (KeepAlive не поднимет её сам).
of_service_stop() {
  local i=0
  of_service_loaded "$1" || return 0
  of_launchctl bootout "$(of_launchd_domain)/$OF_LABEL_PREFIX.$1" 2>/dev/null || true
  while of_service_loaded "$1" && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done
}
of_service_start() {
  local plist
  plist="$(of_launchd_plist "$1")"
  [ -f "$plist" ] || of_die "служба $OF_LABEL_PREFIX.$1 не установлена — bash deploy/macos/install.sh"
  of_service_loaded "$1" || of_launchctl bootstrap "$(of_launchd_domain)" "$plist"
}
of_service_restart() {
  if of_service_loaded "$1"; then of_launchctl kickstart -k "$(of_launchd_domain)/$OF_LABEL_PREFIX.$1"
  else of_service_start "$1"; fi
}

# Ответ /api/health: ждём "db":"ok" до $1 секунд. Печатает JSON последнего ответа.
of_health() {
  local limit="${1:-90}" start=$SECONDS body=""
  while [ $((SECONDS - start)) -lt "$limit" ]; do
    body="$(curl -fsS --max-time 3 "http://127.0.0.1:$OF_PORT/api/health" 2>/dev/null || true)"
    case "$body" in *'"db":"ok"'*) echo "$body"; return 0 ;; esac
    sleep 2
  done
  echo "${body:-нет ответа}"
  return 1
}
