#!/bin/bash
# PURPOSE: Ставит (или снимает) службы Open Finance в launchd на macOS-сервере.
# Шаблоны deploy/macos/launchd/*.plist → /Library/LaunchDaemons (root:wheel 0644).
# LaunchDaemon с UserName стартует при загрузке, без входа в систему, и работает
# от имени обычного пользователя — root нужен только для установки.
#
#   sudo bash deploy/macos/install-launchd.sh                      все четыре службы
#   sudo bash deploy/macos/install-launchd.sh postgres app         только указанные
#   sudo bash deploy/macos/install-launchd.sh --uninstall [имена]  снять
#
# Переменные: OF_APP_DIR (по умолчанию ~/srv/open-finance пользователя, вызвавшего sudo),
# OF_BREW (/opt/homebrew). Канон — docs/DEPLOY_MAC.md, фаза F.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[ "$(id -u)" -eq 0 ] || { echo "✗ нужен sudo" >&2; exit 1; }
RUN_USER="${SUDO_USER:-}"
[ -n "$RUN_USER" ] && [ "$RUN_USER" != root ] || { echo "✗ запускать через sudo из-под обычного пользователя" >&2; exit 1; }
RUN_HOME="$(dscl . -read "/Users/$RUN_USER" NFSHomeDirectory | awk '{print $2}')"
APP_DIR="${OF_APP_DIR:-$RUN_HOME/srv/open-finance}"
BREW="${OF_BREW:-/opt/homebrew}"
LOG_DIR="$RUN_HOME/Library/Logs/open-finance"
DEST=/Library/LaunchDaemons

UNINSTALL=0
if [ "${1:-}" = "--uninstall" ]; then UNINSTALL=1; shift; fi
NAMES=("$@")
[ "${#NAMES[@]}" -gt 0 ] || NAMES=(postgres app ozon-sync backup)

# Путь подставляется в XML: запрещаем символы, которые сломали бы sed или plist.
case "$APP_DIR$RUN_HOME$BREW" in
  *[\&\|\<\>\"\']*) echo "✗ недопустимые символы в путях" >&2; exit 1 ;;
esac

for name in "${NAMES[@]}"; do
  label="local.openfinance.$name"
  src="$HERE/launchd/$label.plist"
  dst="$DEST/$label.plist"
  [ -f "$src" ] || { echo "✗ нет шаблона $src" >&2; exit 1; }

  launchctl bootout "system/$label" 2>/dev/null || true
  if [ "$UNINSTALL" -eq 1 ]; then
    rm -f "$dst"
    echo "− $label снят"
    continue
  fi

  [ -f "$APP_DIR/deploy/macos/of-run.sh" ] || { echo "✗ нет $APP_DIR/deploy/macos/of-run.sh — клонируйте репозиторий в $APP_DIR" >&2; exit 1; }
  install -d -o "$RUN_USER" -g staff -m 0750 "$LOG_DIR"

  tmp="$(mktemp)"
  sed -e "s|__USER__|$RUN_USER|g" -e "s|__HOME__|$RUN_HOME|g" \
      -e "s|__APP_DIR__|$APP_DIR|g" -e "s|__BREW__|$BREW|g" -e "s|__LOG_DIR__|$LOG_DIR|g" \
      "$src" > "$tmp"
  plutil -lint "$tmp" > /dev/null || { echo "✗ $label: plist не прошёл plutil -lint" >&2; rm -f "$tmp"; exit 1; }
  install -o root -g wheel -m 0644 "$tmp" "$dst"
  rm -f "$tmp"
  launchctl bootstrap system "$dst"
  echo "+ $label установлен"
done

if [ "$UNINSTALL" -eq 0 ]; then
  echo
  echo "Проверка: sudo launchctl print system/local.openfinance.app | grep -E 'state|pid|last exit'"
  echo "Логи:     ls -lt $LOG_DIR | head"
fi
