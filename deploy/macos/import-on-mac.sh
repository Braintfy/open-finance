#!/bin/bash
# PURPOSE: Разворачивает на Mac пакет переноса, собранный на ПК скриптом
# export-from-pc.ps1: проверяет sha256, создаёт роль и базу, восстанавливает
# дамп, сверяет число строк по каждой таблице, собирает .env.production.
# Миграции НЕ запускает — только сообщает, если журнал отстаёт.
#
#   bash deploy/macos/import-on-mac.sh ~/of-transfer/<метка> --url https://<имя>.<tailnet>.ts.net
#
# Непустую базу не трогает. --replace (удалить и восстановить заново) — только
# по явному решению владельца: это удаление данных (жёсткое правило 14).
# Канон — docs/DEPLOY_MAC.md, фаза D.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

BUNDLE="${1:-}"
shift || true
APP_URL_ARG=""
REPLACE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --url) APP_URL_ARG="${2:-}"; shift 2 ;;
    --replace) REPLACE=1; shift ;;
    *) of_die "неизвестный аргумент $1" ;;
  esac
done
[ -d "$BUNDLE" ] || of_die "использование: import-on-mac.sh <каталог пакета> --url https://…"
[ -n "$APP_URL_ARG" ] || of_die "нужен --url: адрес, по которому хаб будет открываться (HTTPS, см. фазу G)"
case "$APP_URL_ARG" in https://*) ;; *) of_die "--url должен начинаться с https:// — в проде cookie secure, по HTTP вход не работает" ;; esac
BUNDLE="$(cd "$BUNDLE" && pwd)"

echo "→ 1. целостность пакета"
(cd "$BUNDLE" && shasum -a 256 -c MANIFEST.sha256 --quiet) || of_die "sha256 не сходится — пакет повреждён при передаче"
[ -f "$BUNDLE/db.dump" ] && [ -f "$BUNDLE/env.local" ] && [ -f "$BUNDLE/counts.txt" ] || of_die "в пакете нет db.dump, env.local или counts.txt"

echo "→ 2. Postgres на порту $OF_PG_PORT"
"$OF_PG_BIN/pg_isready" -h /tmp -p "$OF_PG_PORT" > /dev/null || of_die "Postgres не отвечает — фаза C (служба local.openfinance.postgres)"

exists="$(of_psql -d postgres -tAc "select 1 from pg_database where datname='$OF_PG_DB'")"
if [ "$exists" = "1" ]; then
  tables="$(of_psql -d "$OF_PG_DB" -tAc "select count(*) from information_schema.tables where table_schema='public'")"
  if [ "$tables" != "0" ]; then
    [ "$REPLACE" -eq 1 ] || of_die "база $OF_PG_DB уже содержит $tables таблиц — не трогаю. Пересоздать только по решению владельца: --replace"
    echo "⚠ --replace: база $OF_PG_DB будет удалена и восстановлена из пакета"
    of_psql -d postgres -c "drop database \"$OF_PG_DB\" with (force)"
    exists=""
  fi
fi

echo "→ 3. роль и база"
PG_PASS_FILE="$HOME/.of-pg-pass"
if [ ! -s "$PG_PASS_FILE" ]; then
  (umask 077; openssl rand -hex 24 > "$PG_PASS_FILE")
fi
PG_PASS="$(cat "$PG_PASS_FILE")"
role="$(of_psql -d postgres -tAc "select 1 from pg_roles where rolname='$OF_PG_APP_USER'")"
if [ "$role" = "1" ]; then
  of_psql -d postgres -c "alter role \"$OF_PG_APP_USER\" with login password '$PG_PASS'" > /dev/null
else
  of_psql -d postgres -c "create role \"$OF_PG_APP_USER\" with login password '$PG_PASS'" > /dev/null
fi
[ "$exists" = "1" ] || of_psql -d postgres -c "create database \"$OF_PG_DB\" owner \"$OF_PG_APP_USER\" encoding 'UTF8' lc_collate 'C' lc_ctype 'C' template template0" > /dev/null
# Расширения ставит суперпользователь (vector — недоверенное), до восстановления.
for ext in vector uuid-ossp pgcrypto pg_trgm unaccent; do
  of_psql -d "$OF_PG_DB" -c "create extension if not exists \"$ext\"" > /dev/null
done

echo "→ 4. восстановление дампа"
set +e
"$OF_PG_BIN/pg_restore" -h /tmp -p "$OF_PG_PORT" -d "$OF_PG_DB" \
  --no-owner --no-acl --role="$OF_PG_APP_USER" "$BUNDLE/db.dump" 2> "$BUNDLE/restore.log"
rc=$?
set -e
# Ожидаемый шум: COMMENT ON EXTENSION требует владельца расширения. Остальное — разбирать.
other="$(grep -c 'ERROR' "$BUNDLE/restore.log" || true)"
noise="$(grep 'ERROR' "$BUNDLE/restore.log" | grep -c -E 'must be owner of extension|already exists' || true)"
echo "   pg_restore: код $rc, ошибок $other (из них ожидаемых $noise) — $BUNDLE/restore.log"

echo "→ 5. сверка числа строк с ПК"
of_psql -d "$OF_PG_DB" -tA -F ' ' -f "$HERE/table-counts.sql" > "$BUNDLE/counts.mac.txt"
tr -d '\r' < "$BUNDLE/counts.txt" > "$BUNDLE/counts.pc.txt"
if diff -u "$BUNDLE/counts.pc.txt" "$BUNDLE/counts.mac.txt" > "$BUNDLE/counts.diff"; then
  echo "✓ все таблицы совпали построчно ($(wc -l < "$BUNDLE/counts.txt" | tr -d ' ') таблиц)"
else
  echo "✗ расхождения в числе строк — $BUNDLE/counts.diff:" >&2
  head -40 "$BUNDLE/counts.diff" >&2
  exit 1
fi

echo "→ 6. .env.production"
target="$OF_APP_DIR/.env.production"
[ -e "$target" ] && target="$OF_APP_DIR/.env.production.new"
OVERRIDE='^(export )?(NODE_ENV|DATABASE_URL|APP_URL|NEXTAUTH_URL|FEATURE_OPEN_REGISTRATION|FEATURE_ONBOARDING_WIZARD|FEATURE_DEFAULT_PLAN|FEATURE_BILLING_MOCK|POSTGRES_[A-Z_]*|REDIS_[A-Z_]*|MINIO_[A-Z_]*|ADMINER_[A-Z_]*|SEED_ADMIN_[A-Z_]*)='
(
  umask 077
  {
    echo "# Собрано import-on-mac.sh $(date '+%Y-%m-%d') из .env.local ПК. Ключи шифрования — те же, что на ПК."
    tr -d '\r' < "$BUNDLE/env.local" | grep -Ev "$OVERRIDE" || true
    echo
    echo "# --- прод на Mac"
    echo "NODE_ENV=production"
    echo "DATABASE_URL=postgresql://$OF_PG_APP_USER:$PG_PASS@127.0.0.1:$OF_PG_PORT/$OF_PG_DB"
    echo "APP_URL=$APP_URL_ARG"
    echo "NEXTAUTH_URL=$APP_URL_ARG"
    echo "FEATURE_OPEN_REGISTRATION=false"
    echo "FEATURE_ONBOARDING_WIZARD=false"
    echo "FEATURE_DEFAULT_PLAN=pro"
    echo "FEATURE_BILLING_MOCK=true"
  } > "$target"
)
for k in NEXTAUTH_SECRET INBOX_SECRET_KEY MARKETPLACE_SECRET_KEY; do
  grep -q "^$k=." "$target" || echo "⚠ в $target нет $k — без него не расшифруются ключи Ozon/почты или сессии"
done
echo "✓ $target (права 600)"

echo "→ 7. личные файлы"
if [ -f "$BUNDLE/SERVER.local.md" ]; then
  (umask 077; cp "$BUNDLE/SERVER.local.md" "$OF_APP_DIR/SERVER.local.md")
  echo "✓ SERVER.local.md → $OF_APP_DIR (вне git по маске *.local.md)"
fi
if [ -d "$BUNDLE/private" ] && [ -d "$HOME/of-private/.git" ]; then
  echo "  ~/of-private — клон приватного репозитория, файлы из пакета не копирую (берите git pull)"
elif [ -d "$BUNDLE/private" ]; then
  mkdir -p "$HOME/of-private" && chmod 700 "$HOME/of-private"
  cp -R "$BUNDLE/private/." "$HOME/of-private/"
  echo "✓ бизнес-файлы → ~/of-private"
fi

read -r repo applied <<< "$(of_migrations_pending)"
echo
echo "Миграции: в репозитории $repo, применено $applied."
if [ "$repo" != "$applied" ]; then
  echo "⚠ журнал отстаёт — применить по скилу of-db-migrate (агент сам не запускает)."
fi
echo "Дальше: фаза E (сборка) — bash deploy/macos/deploy.sh. Пакет $BUNDLE содержит секреты: удалить после проверки."
