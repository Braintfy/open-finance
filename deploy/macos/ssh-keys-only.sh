#!/bin/bash
# PURPOSE: Отключает вход по паролю в SSH на Mac-сервере (остаётся только по ключу).
# Запускает ВЛАДЕЛЕЦ, когда ключи всех машин (ПК, ноутбук) уже в ~/.ssh/authorized_keys
# и вход по ним проверен:   sudo bash ~/srv/open-finance/deploy/macos/ssh-keys-only.sh
# Откат: sudo rm /etc/ssh/sshd_config.d/000-of-keys-only.conf && sudo launchctl kickstart -k system/com.openssh.sshd
# Канон — docs/DEPLOY_MAC.md §3.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "✗ нужен sudo" >&2; exit 1; }
RUN_USER="${SUDO_USER:-}"
[ -n "$RUN_USER" ] && [ "$RUN_USER" != root ] || { echo "✗ запускать через sudo из-под обычного пользователя" >&2; exit 1; }
RUN_HOME="$(dscl . -read "/Users/$RUN_USER" NFSHomeDirectory | awk '{print $2}')"
KEYS="$RUN_HOME/.ssh/authorized_keys"

# Без ключей отключение пароля закрыло бы вход по SSH совсем.
n="$(grep -cE '^(from="[^"]*" )?(ssh-ed25519|ssh-rsa|ecdsa-sha2-[a-z0-9-]+) ' "$KEYS" 2>/dev/null || true)"
[ "${n:-0}" -gt 0 ] || { echo "✗ в $KEYS нет ключей — сначала добавить ключ ПК/ноутбука (docs/DEPLOY_MAC.md §3)" >&2; exit 1; }
echo "ключей в authorized_keys: $n"
grep -oE '[^ ]+$' "$KEYS" | sed 's/^/  - /'

# 000- — раньше системного 100-macos.conf: sshd берёт первое встреченное значение.
CONF=/etc/ssh/sshd_config.d/000-of-keys-only.conf
grep -qE '^Include /etc/ssh/sshd_config\.d/\*' /etc/ssh/sshd_config \
  || { echo "✗ /etc/ssh/sshd_config не подключает sshd_config.d — настроить вручную" >&2; exit 1; }
printf '# Open Finance: вход только по ключу (deploy/macos/ssh-keys-only.sh)\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n' > "$CONF"
chmod 644 "$CONF"
/usr/sbin/sshd -t || { rm -f "$CONF"; echo "✗ sshd -t не принял конфиг — откатил" >&2; exit 1; }
launchctl kickstart -k system/com.openssh.sshd 2>/dev/null || true
echo "✓ вход по паролю отключён ($CONF). Проверить с ПК: ssh of-server 'echo ok' (без пароля)"
echo "  ssh -o PubkeyAuthentication=no firay@of-server.local  → должен отказать"
