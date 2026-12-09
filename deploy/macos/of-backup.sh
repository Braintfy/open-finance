#!/bin/bash
# PURPOSE: Бэкап Open Finance на macOS-сервере одним архивом: дамп базы + секреты +
# число строк + конфиги launchd; проверка читаемости дампа, ротация, копия на второй диск.
# Ничего не останавливает и не меняет в базе. По расписанию запускается через
# `of-run.sh backup` (раз в сутки после 04:00 МСК); руками: `bash deploy/macos/of-backup.sh`.
# Канон — docs/DEPLOY_MAC.md, раздел «Бэкап».
#
# Архив ~/of-backups/of-backup-ГГГГММДД-ЧЧММСС.tar:
#   db.dump       pg_dump -Fc (восстановление — pg_restore, см. docs/DEPLOY_MAC.md)
#   secrets.tgz   .env.production, SERVER.local.md, корневой CA Caddy — без MARKETPLACE_SECRET_KEY
#                 и INBOX_SECRET_KEY дамп не расшифрует сохранённые ключи Ozon и почты
#   counts.txt    точное число строк каждой таблицы — эталон для проверки восстановления
#   config.tgz    plist-ы служб local.openfinance.*
#   MANIFEST      версия, коммит, размеры, sha256
# Есть gpg и файл ~/.of-backup-pass (600) → архив шифруется (tar.gpg).
# OF_BACKUP_MIRROR=/Volumes/<диск>/of-backups → вторая копия на внешний диск.
# KEEP=14 — сколько последних архивов хранить.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

KEEP="${KEEP:-14}"
PASS_FILE="${PASS_FILE:-$HOME/.of-backup-pass}"
MIRROR="${OF_BACKUP_MIRROR:-$(of_env_get OF_BACKUP_MIRROR)}"
[ "$KEEP" -ge 1 ] 2>/dev/null || of_die "KEEP должен быть числом >= 1"

[ -r "$OF_ENV_FILE" ] || of_die "нет $OF_ENV_FILE — без секретов бэкап бесполезен"
[ -L "$OF_BACKUP_DIR" ] && of_die "$OF_BACKUP_DIR — симлинк, отказ"
of_pg_ready >/dev/null 2>&1 || of_die "база не отвечает ($(of_db_mode)) — бэкап не сделан"
umask 077
mkdir -p "$OF_BACKUP_DIR"
chmod 700 "$OF_BACKUP_DIR"

STAMP="$(date +%Y%m%d-%H%M%S)"
BUNDLE="$OF_BACKUP_DIR/of-backup-$STAMP.tar"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/of-backup.XXXXXXXX")"
trap 'rm -rf "$WORK"; rm -f "$BUNDLE.partial" "$BUNDLE.partial.gpg"' EXIT

of_log "база $OF_PG_DB ($(of_db_mode))"
of_pg_dump "$OF_PG_DB" > "$WORK/db.dump"
# Пустой или обрезанный дамп — худший вид бэкапа: он есть, но не восстанавливается.
of_pg_restore --list < "$WORK/db.dump" > /dev/null || of_die "дамп не читается pg_restore — бэкап прерван"

of_log "число строк по таблицам"
of_psql -d "$OF_PG_DB" -tA -F ' ' < "$HERE/table-counts.sql" > "$WORK/counts.txt"

of_log "секреты"
mkdir -p "$WORK/secrets"
cp -p "$OF_ENV_FILE" "$WORK/secrets/"
[ -f "$OF_APP_DIR/SERVER.local.md" ] && cp -p "$OF_APP_DIR/SERVER.local.md" "$WORK/secrets/"
# Корневой CA Caddy: без него после восстановления придётся заново ставить сертификат на все клиенты.
if docker inspect "$OF_CADDY_CONTAINER" >/dev/null 2>&1; then
  docker cp "$OF_CADDY_CONTAINER:/data/caddy/pki/authorities/local" "$WORK/secrets/caddy-ca" >/dev/null 2>&1 \
    || of_log "предупреждение: CA Caddy не скопирован (ещё не выпущен?)"
fi
tar -czf "$WORK/secrets.tgz" -C "$WORK/secrets" .
rm -rf "$WORK/secrets"

of_log "конфиги launchd"
mkdir -p "$WORK/config"
for p in "$HOME/Library/LaunchAgents/$OF_LABEL_PREFIX".*.plist "/Library/LaunchDaemons/$OF_LABEL_PREFIX".*.plist; do
  if [ -f "$p" ]; then cp -p "$p" "$WORK/config/"; fi
done
tar -czf "$WORK/config.tgz" -C "$WORK/config" .
rm -rf "$WORK/config"

{
  echo "created: $(date '+%Y-%m-%dT%H:%M:%S%z')"
  echo "host: $(scutil --get LocalHostName 2>/dev/null || hostname)"
  echo "db-mode: $(of_db_mode)"
  echo "version: $(grep -m1 -o '^## \[[0-9.]*\]' "$OF_APP_DIR/CHANGELOG.md" || echo '?')"
  echo "commit: $(git -C "$OF_APP_DIR" rev-parse --short HEAD 2>/dev/null || echo '?')"
  echo "app-build: $(cat "$OF_APP_DIR/.next/BUILD_ID" 2>/dev/null || echo '?')"
  echo "migrations: $(of_migrations_applied)"
  echo "db-size: $(of_psql -d "$OF_PG_DB" -tAc 'select pg_size_pretty(pg_database_size(current_database()))')"
  echo "--- sizes"
  (cd "$WORK" && ls -l db.dump secrets.tgz counts.txt config.tgz)
  echo "--- sha256"
  (cd "$WORK" && shasum -a 256 db.dump secrets.tgz counts.txt config.tgz)
} > "$WORK/MANIFEST"

# Пишем в *.partial и переименовываем: оборванный архив не должен выглядеть готовым.
tar -cf "$BUNDLE.partial" -C "$WORK" MANIFEST db.dump secrets.tgz counts.txt config.tgz
if [ -r "$PASS_FILE" ] && command -v gpg >/dev/null 2>&1; then
  gpg --batch --yes --pinentry-mode loopback --passphrase-file "$PASS_FILE" \
      --symmetric --cipher-algo AES256 -o "$BUNDLE.partial.gpg" "$BUNDLE.partial"
  rm -f "$BUNDLE.partial"
  FINAL="$BUNDLE.gpg"
  mv -f "$BUNDLE.partial.gpg" "$FINAL"
else
  FINAL="$BUNDLE"
  mv -f "$BUNDLE.partial" "$FINAL"
  of_log "архив НЕ зашифрован (нет $PASS_FILE): внутри секреты — не класть в облачные папки"
fi
chmod 600 "$FINAL"
of_log "✓ $FINAL ($(du -h "$FINAL" | awk '{print $1}'))"

# Ротация: KEEP самых свежих по времени изменения. Обход масок через for, а не `ls маска`:
# несовпавшая маска при pipefail роняла скрипт уже после создания архива.
rotate() {
  local dir="$1" f n=0
  local files=()
  for f in "$dir"/of-backup-*.tar "$dir"/of-backup-*.tar.gpg; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then files+=("$f"); n=$((n + 1)); fi
  done
  [ "$n" -gt "$KEEP" ] || return 0
  ls -1t "${files[@]}" | tail -n +"$((KEEP + 1))" | while IFS= read -r old; do
    rm -f -- "$old"
    of_log "ротация: удалён $(basename "$old")"
  done
}
rotate "$OF_BACKUP_DIR"

# Архив на том же диске, что и база, от отказа диска не спасает.
if [ -n "$MIRROR" ]; then
  if [ -d "$MIRROR" ]; then
    cp "$FINAL" "$MIRROR/" && of_log "✓ копия в $MIRROR"
    rotate "$MIRROR"
  else
    of_log "⚠ OF_BACKUP_MIRROR=$MIRROR не подключён — вторая копия не сделана"
  fi
fi
cat "$WORK/MANIFEST"
