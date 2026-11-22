#!/bin/bash
# PURPOSE: Единая точка запуска служб Open Finance под launchd на macOS.
#   of-run.sh postgres    Postgres 16 (127.0.0.1:5434), быстрая остановка по SIGTERM
#   of-run.sh app         next start на 127.0.0.1:3000 — ОДИН процесс
#   of-run.sh ozon-sync   ежедневный синк Ozon (scripts/sync-ozon-daily.ts)
#   of-run.sh backup      ночной бэкап (deploy/macos/of-backup.sh)
# Вызывается из plist-ов deploy/macos/launchd/*.plist; руками — для отладки.
# Логи — ~/Library/Logs/open-finance/<служба>-ГГГГММДД.log. Канон — docs/DEPLOY_MAC.md.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

MODE="${1:-}"
[ -n "$MODE" ] || of_die "использование: of-run.sh postgres|app|ozon-sync|backup"

of_prune_logs
# Весь дальнейший вывод — в суточный лог службы. exec сохраняет PID:
# launchd шлёт SIGTERM прямо в node/postgres, а не в обёртку.
exec > >(of_log_sink "$MODE") 2>&1

case "$MODE" in
  postgres)
    [ -d "$OF_PG_DATA" ] || of_die "нет каталога данных $OF_PG_DATA (brew install postgresql@$OF_PG_VERSION)"
    # SIGTERM у Postgres — «умная» остановка: ждёт, пока отключатся клиенты.
    # Приложение держит пул соединений, launchd через ExitTimeOut убил бы
    # процесс жёстко. Поэтому TERM переводим в SIGINT — быструю остановку.
    "$OF_PG_BIN/postgres" -D "$OF_PG_DATA" -p "$OF_PG_PORT" \
      -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp &
    pid=$!
    trap 'kill -INT "$pid" 2>/dev/null || true' TERM INT
    set +e
    wait "$pid"; code=$?
    # Первый wait прерывается сигналом — дождаться настоящего завершения.
    kill -0 "$pid" 2>/dev/null && { wait "$pid"; code=$?; }
    exit "$code"
    ;;

  app)
    cd "$OF_APP_DIR"
    [ ! -e .env.local ] || of_die ".env.local в прод-каталоге молча перебивает .env.production — удалить его"
    of_load_env "$OF_APP_DIR/.env.production"
    export NODE_ENV=production
    [ -d .next ] || of_die "нет сборки .next — сначала deploy/macos/deploy.sh"
    exec "$OF_APP_DIR/node_modules/.bin/next" start -H 127.0.0.1 -p "${PORT:-3000}"
    ;;

  ozon-sync)
    cd "$OF_APP_DIR"
    of_load_env "$OF_APP_DIR/.env.production"
    export NODE_ENV=production
    # --take-over-stale: брошенный job (процесс умер при деплое) старше 90 минут
    # закрывается как error, иначе он навсегда заблокировал бы ежедневный запуск.
    # Подробности — deploy/ozon-sync/README.md (логика одна для Linux и macOS).
    exec nice -n 10 "$OF_APP_DIR/node_modules/.bin/tsx" scripts/sync-ozon-daily.ts --take-over-stale
    ;;

  backup)
    exec nice -n 10 /bin/bash "$HERE/of-backup.sh"
    ;;

  *)
    of_die "неизвестный режим: $MODE"
    ;;
esac
