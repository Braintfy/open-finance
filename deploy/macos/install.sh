#!/bin/bash
# PURPOSE: Установка и обновление служб Open Finance на macOS-сервере. Идемпотентно:
# каталоги, контейнеры (Postgres + Caddy в Docker), рендер plist-ов из deploy/macos/launchd/
# с реальными путями и загрузка в launchd. Неизменённая и уже загруженная служба не трогается.
#
#   bash deploy/macos/install.sh                 LaunchAgents пользователя, без sudo (канон)
#   bash deploy/macos/install.sh --restart       то же + перезапуск приложения
#   bash deploy/macos/install.sh --site-stock-only   только чтение остатков подключённого сайта
#   bash deploy/macos/install.sh --uninstall     снять службы (контейнеры, база и бэкапы не трогаются)
#   sudo bash deploy/macos/install.sh --system   опция: LaunchDaemons без входа в систему,
#                                                только с OF_DB_MODE=brew (docs/DEPLOY_MAC.md §9)
#   SKIP_DOCKER=1 bash deploy/macos/install.sh   не трогать контейнеры
#
# Попутно снимает службы прежнего варианта ru.openfinance.* (сервер 2026-11-29).
# Канон — docs/DEPLOY_MAC.md.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SITE_ONLY=0
MODE=install
SYSTEM=0
for a in "$@"; do
  case "$a" in
    --site-stock-only) SITE_ONLY=1 ;;
    --restart) MODE=restart ;;
    --uninstall) MODE=uninstall ;;
    --system) SYSTEM=1 ;;
    *) echo "✗ неизвестный флаг $a" >&2; exit 1 ;;
  esac
done

if [ "$SYSTEM" -eq 1 ]; then
  [ "$(id -u)" -eq 0 ] || { echo "✗ --system запускается через sudo" >&2; exit 1; }
  RUN_USER="${SUDO_USER:-}"
  [ -n "$RUN_USER" ] && [ "$RUN_USER" != root ] || { echo "✗ запускать через sudo из-под обычного пользователя" >&2; exit 1; }
  HOME="$(dscl . -read "/Users/$RUN_USER" NFSHomeDirectory | awk '{print $2}')"
  export HOME
  DEST=/Library/LaunchDaemons
  DOMAIN=system
else
  [ "$(id -u)" -ne 0 ] || { echo "✗ без --system запускать от обычного пользователя, не через sudo" >&2; exit 1; }
  RUN_USER="$(id -un)"
  DEST="$HOME/Library/LaunchAgents"
  DOMAIN="gui/$(id -u)"
fi

. "$HERE/lib.sh"
APP_DIR="$OF_APP_DIR"
case "$APP_DIR$HOME$OF_LOG_DIR" in
  *[\&\|\<\>\"\']*) of_die "недопустимые символы в путях" ;;
esac

SERVICES="app ozon-sync backup awake"
[ "$(of_db_mode)" = brew ] && SERVICES="postgres $SERVICES"

site_pin="$HOME/.openfinance-sites/restoremind/tenant.json"
if [ "$SITE_ONLY" -eq 1 ]; then
  [ "$MODE" = install ] && [ -f "$site_pin" ] || of_die "для --site-stock-only сначала настройте источник"
  SERVICES=site-stock
elif [ -f "$site_pin" ] || [ "$MODE" = uninstall ]; then
  SERVICES="$SERVICES site-stock"
fi

loaded() { launchctl print "$DOMAIN/$1" >/dev/null 2>&1; }
bootout_wait() {
  local label="$1" i=0
  loaded "$label" || return 0
  launchctl bootout "$DOMAIN/$label" 2>/dev/null || true
  while loaded "$label" && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done
}

# Прежний вариант 2026-11-29 (ru.openfinance.*, каталог ~/open-finance/open-finance): снять.
remove_legacy() {
  local p label
  [ "$SYSTEM" -eq 0 ] || return 0
  for p in "$HOME/Library/LaunchAgents"/ru.openfinance.*.plist; do
    [ -f "$p" ] || continue
    label="$(basename "$p" .plist)"
    bootout_wait "$label"
    rm -f "$p"
    of_log "снят прежний агент $label"
  done
}

if [ "$MODE" = uninstall ]; then
  for name in postgres $SERVICES; do
    label="$OF_LABEL_PREFIX.$name"
    [ -f "$DEST/$label.plist" ] || loaded "$label" || continue
    bootout_wait "$label"
    rm -f "$DEST/$label.plist"
    of_log "снят $label"
  done
  of_log "службы сняты. Контейнеры, база, .env.production и бэкапы не тронуты."
  exit 0
fi

# --- Проверки
[ -f "$OF_APP_DIR/deploy/macos/of-run.sh" ] || of_die "нет $OF_APP_DIR/deploy/macos/of-run.sh — клонируйте репозиторий в $OF_APP_DIR"
[ -f "$OF_ENV_FILE" ] || of_die "нет $OF_ENV_FILE (права 600, вне git) — docs/DEPLOY_MAC.md"
chmod 600 "$OF_ENV_FILE"
[ ! -e "$OF_APP_DIR/.env.local" ] || of_die ".env.local в прод-каталоге перебивает .env.production — удалить"
command -v node >/dev/null || of_die "node не найден (ожидается Volta: $VOLTA_HOME/bin или brew node@22)"
[ -d "$OF_APP_DIR/node_modules" ] || of_log "⚠ нет node_modules — bash deploy/macos/deploy.sh соберёт"
[ -f "$OF_APP_DIR/.next/BUILD_ID" ] || of_log "⚠ нет сборки .next — приложение не стартует до deploy.sh"
if [ "$SYSTEM" -eq 1 ] && [ "$(of_db_mode)" != brew ]; then
  of_die "--system только с OF_DB_MODE=brew: Docker Desktop без входа пользователя не стартует"
fi

mkdir -p "$OF_LOG_DIR" "$OF_STATE_DIR" "$OF_BACKUP_DIR" "$DEST"
chmod 700 "$OF_STATE_DIR" "$OF_BACKUP_DIR"
[ "$SYSTEM" -eq 0 ] || chown "$RUN_USER":staff "$OF_LOG_DIR" "$OF_STATE_DIR" "$OF_BACKUP_DIR"

[ "$SITE_ONLY" -eq 1 ] || remove_legacy

# --- Контейнеры (база в Docker и/или Caddy)
if [ "$SITE_ONLY" -eq 0 ] && [ "${SKIP_DOCKER:-0}" != 1 ] && [ "$SYSTEM" -eq 0 ]; then
  want=""
  [ "$(of_db_mode)" = docker ] && want="postgres"
  [ "$(of_https_mode)" = caddy ] && want="$want caddy"
  if [ -n "$want" ]; then
    command -v docker >/dev/null || of_die "docker CLI не найден (Docker Desktop)"
    of_wait_docker 300 || of_die "Docker Desktop не отвечает"
    of_log "docker compose up -d$want"
    # shellcheck disable=SC2086
    of_compose up -d $want
  fi
fi

# --- launchd
TMP="$(mktemp -d "${TMPDIR:-/tmp}/of-install.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
changed_app=0
for name in $SERVICES; do
  label="$OF_LABEL_PREFIX.$name"
  src="$HERE/launchd/$label.plist"
  dst="$DEST/$label.plist"
  [ -f "$src" ] || of_die "нет шаблона $src"
  sed -e "s|__HOME__|$HOME|g" -e "s|__APP_DIR__|$APP_DIR|g" -e "s|__LOG_DIR__|$OF_LOG_DIR|g" "$src" > "$TMP/$label.plist"
  # LaunchDaemon работает от имени пользователя, root нужен только для установки.
  [ "$SYSTEM" -eq 0 ] || plutil -insert UserName -string "$RUN_USER" "$TMP/$label.plist"
  plutil -lint -s "$TMP/$label.plist" || of_die "битый plist $label"

  if loaded "$label" && cmp -s "$TMP/$label.plist" "$dst"; then
    of_log "$label: без изменений, загружена"
  else
    bootout_wait "$label"
    if [ "$SYSTEM" -eq 1 ]; then install -o root -g wheel -m 0644 "$TMP/$label.plist" "$dst"
    else install -m 0644 "$TMP/$label.plist" "$dst"; fi
    launchctl enable "$DOMAIN/$label" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$dst" || of_die "launchctl bootstrap $label не удался"
    of_log "$label: установлена и загружена"
    [ "$name" = app ] && changed_app=1
  fi
done

if [ "$MODE" = restart ] && [ "$changed_app" -eq 0 ]; then
  of_log "перезапуск $OF_LABEL_PREFIX.app"
  launchctl kickstart -k "$DOMAIN/$OF_LABEL_PREFIX.app"
fi

echo
of_log "состояние служб ($DOMAIN):"
for name in $SERVICES; do
  printf '   %-28s %s\n' "$OF_LABEL_PREFIX.$name" "$(of_service_state "$name")"
done
echo "   логи: $OF_LOG_DIR"
