#!/bin/bash
# PURPOSE: Provision the approved, locked single-file reader without modifying sshd or application configuration.
set -euo pipefail
umask 077
[[ $EUID -eq 0 && $# -eq 0 ]] || exit 1
cd "$(dirname "$0")"
home=/var/lib/of-stock-view
shell=/usr/local/libexec/of-stock-cat
worker=/usr/local/libexec/of-stock-export.py
base=/etc/systemd/system/of-stock-export
read -r kind key _ || exit 1
[[ "$kind" = ssh-ed25519 && "$key" =~ ^[A-Za-z0-9+/]{68}$ ]] || exit 1
printf '%s %s\n' "$kind" "$key" | ssh-keygen -l -f - >/dev/null
systemctl is-active --quiet stores-inventory.service
for user in of-stock-view of-stock-export; do
  if getent passwd "$user" >/dev/null || getent group "$user" >/dev/null; then
    echo 'An account already exists. Inspect before proceeding.' >&2
    exit 1
  fi
done
for path in "$shell" "$worker" "$home" "$base.service" "$base.timer"; do
  [[ ! -e "$path" && ! -L "$path" ]] || exit 1
done
for path in /var/lib /usr/local/libexec /etc/systemd/system; do
  [[ ! -L "$path" && -d "$path" && "$(stat -c %u "$path")" = 0 && -z "$(find "$path" -maxdepth 0 -perm /022 -print)" ]] || exit 1
done
/usr/bin/python3 -ISB -c 'compile(open("export-stock.py", encoding="utf8").read(), "export-stock.py", "exec")'
/bin/sh -n stock-view.sh
install -m 0755 -o root -g root stock-view.sh "$shell"
install -m 0755 -o root -g root export-stock.py "$worker"
useradd --system --user-group --no-create-home --no-log-init --home-dir "$home" --shell "$shell" of-stock-view
[[ "$(passwd -S of-stock-view | awk '{print $2}')" = L ]]
install -d -o root -g of-stock-view -m 0750 "$home" "$home/.ssh" "$home/snapshot"
printf 'restrict,command="stock-only" %s %s\n' "$kind" "$key" > "$home/.ssh/authorized_keys"
chown root:of-stock-view "$home/.ssh/authorized_keys"
chmod 0640 "$home/.ssh/authorized_keys"
install -m 0644 -o root -g root of-stock-export.service "$base.service"
install -m 0644 -o root -g root of-stock-export.timer "$base.timer"
systemd-analyze verify "$base.service" "$base.timer"
systemctl daemon-reload
systemctl start of-stock-export.service
[[ -s "$home/snapshot/stock.json" ]]
echo 'One private projection ready. Verify the restricted SSH session before enabling the timer.'
