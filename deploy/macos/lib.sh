#!/bin/bash
# PURPOSE: Общие функции скриптов сервера на macOS: пути, PATH для launchd,
# безопасная загрузка .env.production (без eval), ротация логов.
# Подключается через `. deploy/macos/lib.sh`. Канон — docs/DEPLOY_MAC.md.
#
# Совместимость: системный /bin/bash на macOS — версия 3.2. Никаких
# ассоциативных массивов, ${var,,}, printf '%(...)T' и mapfile.

OF_BREW="${OF_BREW:-/opt/homebrew}"
OF_APP_DIR="${OF_APP_DIR:-$HOME/srv/open-finance}"
OF_LOG_DIR="${OF_LOG_DIR:-$HOME/Library/Logs/open-finance}"
OF_PG_VERSION="${OF_PG_VERSION:-16}"
OF_PG_BIN="$OF_BREW/opt/postgresql@$OF_PG_VERSION/bin"
OF_PG_DATA="${OF_PG_DATA:-$OF_BREW/var/postgresql@$OF_PG_VERSION}"
OF_PG_PORT="${OF_PG_PORT:-5434}"
OF_PG_DB="${OF_PG_DB:-openfinance}"
OF_PG_APP_USER="${OF_PG_APP_USER:-openfinance_user}"
OF_NODE_BIN="${OF_NODE_BIN:-$OF_BREW/opt/node@22/bin}"

# launchd запускает задания с минимальным PATH (/usr/bin:/bin:/usr/sbin:/sbin) —
# node, pnpm и postgres оттуда не видны. node@22 и postgresql@16 в Homebrew
# keg-only, поэтому их каталоги перечислены явно.
export PATH="$OF_NODE_BIN:$OF_PG_BIN:$OF_BREW/bin:$OF_BREW/sbin:/usr/bin:/bin:/usr/sbin:/sbin"
export TZ="${TZ:-Europe/Moscow}"

of_die() { echo "✗ $*" >&2; exit 1; }

# Загрузка KEY=VALUE без исполнения содержимого файла: `. .env` выполнил бы
# любую строку, а значения с пробелами или `$` ломались бы молча.
# Снимает CR (файл мог прийти с Windows) и парные кавычки вокруг значения.
# Уже заданные переменные НЕ перетираются — как dotenv в scripts/*.ts.
of_load_env() {
  local file="$1" line key val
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
  local kb
  kb="$(du -sk "$OF_LOG_DIR" 2>/dev/null | awk '{print $1}')"
  while [ "${kb:-0}" -gt 1048576 ]; do
    local oldest
    oldest="$(ls -1tr "$OF_LOG_DIR"/*.log 2>/dev/null | head -1)"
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

# psql/pg_dump от имени владельца кластера (пользователь macOS) через сокет.
of_psql() { "$OF_PG_BIN/psql" -h /tmp -p "$OF_PG_PORT" -v ON_ERROR_STOP=1 "$@"; }

# Сколько миграций в репозитории и сколько применено в базе.
of_migrations_pending() {
  local repo applied
  repo="$(grep -c '"tag"' "$OF_APP_DIR/drizzle/meta/_journal.json")"
  applied="$(of_psql -d "$OF_PG_DB" -tAc 'select count(*) from drizzle.__drizzle_migrations' 2>/dev/null || echo '?')"
  echo "$repo $applied"
}
