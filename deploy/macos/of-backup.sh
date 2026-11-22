#!/bin/bash
# PURPOSE: Ночной бэкап Open Finance на macOS-сервере: дамп базы + секреты одним
# архивом, проверка читаемости дампа, ротация, копия на второй диск.
# Запускается launchd-заданием local.openfinance.backup (04:30) через of-run.sh;
# руками: `bash deploy/macos/of-backup.sh`. Канон — docs/DEPLOY_MAC.md, фаза H.
#
# Архив of-backup-ГГГГММДД-ЧЧММСС.tar:
#   db.dump       pg_dump -Fc (восстановление — pg_restore, см. import-on-mac.sh)
#   secrets.tgz   .env.production и SERVER.local.md — без MARKETPLACE_SECRET_KEY и
#                 INBOX_SECRET_KEY дамп не расшифрует сохранённые ключи Ozon и почты
#   counts.txt    точное число строк каждой таблицы — эталон для проверки восстановления
#   MANIFEST      версия, размеры, sha256
# Есть gpg и файл ~/.of-backup-pass → архив шифруется (tar.gpg).
# OF_BACKUP_MIRROR=/Volumes/<диск>/of-backups → вторая копия на внешний диск.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

OUT_ROOT="${OF_BACKUP_DIR:-$HOME/of-backups}"
KEEP="${KEEP:-14}"
PASS_FILE="${PASS_FILE:-$HOME/.of-backup-pass}"
MIRROR="${OF_BACKUP_MIRROR:-}"

[ -r "$OF_APP_DIR/.env.production" ] || of_die "нет $OF_APP_DIR/.env.production — без секретов бэкап бесполезен"
[ -L "$OUT_ROOT" ] && of_die "$OUT_ROOT — симлинк, отказ"
umask 077
mkdir -p "$OUT_ROOT"

STAMP="$(date +%Y%m%d-%H%M%S)"
BUNDLE="$OUT_ROOT/of-backup-$STAMP.tar"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/of-backup.XXXXXXXX")"
trap 'rm -rf "$WORK"; rm -f "$BUNDLE.partial" "$BUNDLE.partial.gpg"' EXIT

echo "→ база $OF_PG_DB"
"$OF_PG_BIN/pg_dump" -h /tmp -p "$OF_PG_PORT" -d "$OF_PG_DB" -Fc -f "$WORK/db.dump"
# Обрезанный дамп — худший вид бэкапа: он есть, но не восстанавливается.
"$OF_PG_BIN/pg_restore" --list "$WORK/db.dump" > /dev/null || of_die "дамп не читается pg_restore"

echo "→ число строк по таблицам"
of_psql -d "$OF_PG_DB" -tA -F ' ' -f "$HERE/table-counts.sql" > "$WORK/counts.txt"

echo "→ секреты"
SECRETS=(.env.production)
[ -f "$OF_APP_DIR/SERVER.local.md" ] && SECRETS+=(SERVER.local.md)
tar -czf "$WORK/secrets.tgz" -C "$OF_APP_DIR" "${SECRETS[@]}"

{
  echo "created: $(date '+%Y-%m-%dT%H:%M:%S%z')"
  echo "host: $(scutil --get LocalHostName 2>/dev/null || hostname)"
  echo "version: $(grep -m1 -o '^## \[[0-9.]*\]' "$OF_APP_DIR/CHANGELOG.md" || echo '?')"
  echo "commit: $(git -C "$OF_APP_DIR" rev-parse --short HEAD 2>/dev/null || echo '?')"
  echo "--- sizes"
  (cd "$WORK" && ls -l db.dump secrets.tgz counts.txt)
  echo "--- sha256"
  (cd "$WORK" && shasum -a 256 db.dump secrets.tgz counts.txt)
} > "$WORK/MANIFEST"

tar -cf "$BUNDLE.partial" -C "$WORK" MANIFEST db.dump secrets.tgz counts.txt
if [ -r "$PASS_FILE" ] && command -v gpg >/dev/null 2>&1; then
  gpg --batch --yes --pinentry-mode loopback --passphrase-file "$PASS_FILE" \
      --symmetric --cipher-algo AES256 -o "$BUNDLE.partial.gpg" "$BUNDLE.partial"
  rm -f "$BUNDLE.partial"
  mv "$BUNDLE.partial.gpg" "$BUNDLE.gpg"
  FINAL="$BUNDLE.gpg"
else
  mv "$BUNDLE.partial" "$BUNDLE"
  FINAL="$BUNDLE"
fi
echo "✓ $FINAL ($(du -h "$FINAL" | awk '{print $1}'))"

# Ротация: оставить KEEP последних.
ls -1t "$OUT_ROOT"/of-backup-*.tar* 2>/dev/null | tail -n +"$((KEEP + 1))" | while IFS= read -r old; do
  rm -f "$old"
done

# Архив на том же диске, что и база, от отказа диска не спасает.
if [ -n "$MIRROR" ]; then
  if [ -d "$MIRROR" ]; then
    cp "$FINAL" "$MIRROR/" && echo "✓ копия в $MIRROR"
    ls -1t "$MIRROR"/of-backup-*.tar* 2>/dev/null | tail -n +"$((KEEP + 1))" | while IFS= read -r old; do
      rm -f "$old"
    done
  else
    echo "⚠ OF_BACKUP_MIRROR=$MIRROR не подключён — вторая копия не сделана"
  fi
fi
