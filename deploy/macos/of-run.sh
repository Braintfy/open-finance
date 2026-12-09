#!/bin/bash
# PURPOSE: Единая точка запуска служб Open Finance под launchd на macOS.
#   of-run.sh app                  next start на 0.0.0.0:3000 — ОДИН процесс; ждёт Docker и базу
#   of-run.sh ozon-sync [--now]    синк Ozon раз в сутки после 05:00 МСК (scripts/sync-ozon-daily.ts)
#   of-run.sh backup [--now]       бэкап раз в сутки после 04:00 МСК (deploy/macos/of-backup.sh)
#   of-run.sh postgres             только режим OF_DB_MODE=brew: Postgres 16 из Homebrew
# Вызывается из plist-ов deploy/macos/launchd/*.plist; руками — для отладки и разового запуска.
# Логи — ~/Library/Logs/open-finance/<служба>-ГГГГММДД.log. Канон — docs/DEPLOY_MAC.md.
#
# ozon-sync и backup launchd дёргает каждый час; скрипт сам решает, пора ли: по Москве
# уже >= часа старта и сегодня (МСК) ещё не запускался (отметка ~/.openfinance/<служба>.last).
# Так расписание не зависит от системного часового пояса Mac и догоняет пропуск после
# выключения. --now — запустить сейчас, без проверки времени и без отметки.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

MODE="${1:-}"
[ -n "$MODE" ] || of_die "использование: of-run.sh app|ozon-sync|backup|postgres [--now]"
shift
FORCE=0
if [ "${1:-}" = "--now" ]; then FORCE=1; shift; fi

# Гейт «раз в сутки после HH:00 МСК» — до перенаправления логов, чтобы холостые
# ежечасные вызовы ничего не писали.
due_today() {
  local hour="$1" stamp="$OF_STATE_DIR/$MODE.last"
  [ "$FORCE" -eq 1 ] && return 0
  [ "$(of_msk_hour)" -ge "$hour" ] || return 1
  [ "$(cat "$stamp" 2>/dev/null || true)" != "$(of_msk_date)" ]
}
mark_done() { [ "$FORCE" -eq 1 ] || { mkdir -p "$OF_STATE_DIR"; of_msk_date > "$OF_STATE_DIR/$MODE.last"; }; }

case "$MODE" in
  ozon-sync) due_today 5 || exit 0 ;;
  backup) due_today 4 || exit 0 ;;
esac

of_prune_logs
export OF_IN_SINK=1

run_app() {
  cd "$OF_APP_DIR"
  [ ! -e .env.local ] || of_die ".env.local в прод-каталоге молча перебивает .env.production — удалить его"
  of_wait_db 600 || of_die "база не готова за 10 минут (Docker Desktop запущен? docker ps)"
  of_load_env
  export NODE_ENV=production
  [ -f .next/BUILD_ID ] || of_die "нет сборки .next — сначала bash deploy/macos/deploy.sh"
  local node_bin
  node_bin="$(command -v volta >/dev/null 2>&1 && volta which node 2>/dev/null || command -v node)"
  echo "старт next start на ${OF_APP_HOST:-0.0.0.0}:$OF_PORT, сборка $(cat .next/BUILD_ID), коммит $(git rev-parse --short HEAD 2>/dev/null || echo '?')"
  # 0.0.0.0: Caddy в Docker ходит на host.docker.internal:3000; порт 3000 открыт в LAN
  # (вход по нему не работает — cookie secure, но страницы видны). Только loopback — OF_APP_HOST=127.0.0.1.
  exec "$node_bin" "$OF_APP_DIR/node_modules/next/dist/bin/next" start -H "${OF_APP_HOST:-0.0.0.0}" -p "$OF_PORT"
}

run_ozon_sync() {
  set -e   # вызывается в конвейере после set +e — вернуть строгий режим
  local pid watchdog rc end
  cd "$OF_APP_DIR"
  of_wait_db 120 || of_die "база не готова — повтор в следующий час"
  of_load_env
  export NODE_ENV=production
  echo "старт синка Ozon (сутки МСК $(of_msk_date))"
  TIMEOUT_SEC=3600   # как TimeoutStartSec у systemd-юнита на Pi
  set +e
  # --take-over-stale: брошенный job (процесс умер при деплое) старше 90 минут
  # закрывается как error, иначе он навсегда заблокировал бы ежедневный запуск.
  # Логика и коды возврата — deploy/ozon-sync/README.md (одна для Linux и macOS).
  nice -n 10 "$OF_APP_DIR/node_modules/.bin/tsx" scripts/sync-ozon-daily.ts --take-over-stale "$@" &
  pid=$!
  # Сторож таймаута (в macOS нет `timeout`).
  ( end=$((SECONDS + TIMEOUT_SEC))
    while kill -0 "$pid" 2>/dev/null; do
      if [ "$SECONDS" -ge "$end" ]; then kill -TERM "$pid" 2>/dev/null; echo "таймаут ${TIMEOUT_SEC} с — синк остановлен"; break; fi
      sleep 10
    done ) &
  watchdog=$!
  wait "$pid"; rc=$?
  wait "$watchdog" 2>/dev/null
  set -e
  # Код 2 — не запустился (нет DATABASE_URL, битые аргументы): пусть повторит через час.
  # 0/1/таймаут — попытка за сутки сделана, Ozon больше не дёргаем до завтра.
  [ "$rc" -eq 2 ] || mark_done
  echo "синк завершён с кодом $rc"
  return "$rc"
}

run_backup() {
  set -e   # без этого неудачный бэкап поставил бы отметку «сделано» (mark_done)
  of_wait_db 120 || of_die "база не готова — повтор в следующий час"
  nice -n 10 /bin/bash "$HERE/of-backup.sh"
  mark_done
}

run_postgres() {
  local pid code
  [ "$(of_db_mode)" = brew ] || of_die "служба postgres нужна только при OF_DB_MODE=brew (в каноне база в Docker)"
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
}

case "$MODE" in
  app|postgres)
    # Долгоживущие службы: exec сохраняет PID — launchd шлёт SIGTERM прямо в node/postgres.
    exec > >(of_log_sink "$MODE") 2>&1
    "run_$MODE"
    ;;

  ozon-sync|backup)
    # Короткие задания: вывод через конвейер, чтобы лог дописался до выхода. При
    # exec > >(…) хвост терялся — launchd добивает группу процессов, как только
    # главный процесс завершился, а запись в лог ещё не закончена.
    set +e
    if [ "$MODE" = backup ]; then run_backup 2>&1 | of_log_sink "$MODE"
    else run_ozon_sync "$@" 2>&1 | of_log_sink "$MODE"; fi
    exit "${PIPESTATUS[0]}"
    ;;

  *)
    of_die "неизвестный режим: $MODE"
    ;;
esac
