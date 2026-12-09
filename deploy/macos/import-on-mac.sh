#!/bin/bash
# PURPOSE: Разворачивает на Mac-сервере пакет переноса, собранный на ПК скриптом
# export-from-pc.ps1: проверяет sha256, (пере)создаёт базу, восстанавливает дамп, сверяет
# число строк по каждой таблице, собирает .env.production (ключи шифрования — с ПК,
# адрес, база и флаги — прода), перезапускает приложение. Миграции НЕ запускает.
#
#   bash deploy/macos/import-on-mac.sh ~/of-transfer/<метка> --replace-empty-prod
#   bash deploy/macos/import-on-mac.sh ~/of-transfer/<метка> --url https://<адрес>   (новый сервер, базы нет)
#   bash deploy/macos/import-on-mac.sh --check-target     только проверить, можно ли заменить базу
#
# Непустую базу не трогает. --replace-empty-prod разрешает заменить базу, в которой
# только служебное содержимое свежей установки: не больше одного арендатора и одного
# пользователя, 0 аккаунтов маркетплейсов и ни одной строки в остальных таблицах.
# Перед заменой — полный бэкап (of-backup.sh). Базу с данными заменить нельзя — это
# удаление данных (жёсткое правило проекта), только руками по решению владельца.
# Работает в обоих режимах базы (Docker — канон, Homebrew — опция). Канон — docs/DEPLOY_MAC.md.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

# Можно ли заменить текущую базу: только служебное содержимое свежей установки —
# журнал миграций, администратор с его арендатором (scripts/seed.ts), сессии входа.
# Всё прочее — данные. Печатает итог; код 0 — можно, 1 — нельзя.
check_replaceable() {
  local counts data users tenants accounts
  counts="$(of_psql -d "$OF_PG_DB" -tA -F ' ' < "$HERE/table-counts.sql")"
  data="$(echo "$counts" | awk '$2 > 0 && $1 !~ /^drizzle\./ && $1 != "public.users" && $1 != "public.tenants" && $1 != "public.memberships" && $1 !~ /session/')"
  users="$(echo "$counts" | awk '$1 == "public.users" {print $2}')"
  tenants="$(echo "$counts" | awk '$1 == "public.tenants" {print $2}')"
  accounts="$(echo "$counts" | awk '$1 == "public.marketplace_accounts" {print $2}')"
  echo "   в базе $OF_PG_DB: пользователей ${users:-0}, арендаторов ${tenants:-0}, аккаунтов маркетплейсов ${accounts:-0}, таблиц с другими данными $(echo -n "$data" | grep -c . || true)"
  if [ -n "$data" ] || [ "${users:-0}" -gt 1 ] || [ "${tenants:-0}" -gt 1 ] || [ "${accounts:-0}" -gt 0 ]; then
    echo "✗ в базе есть данные — замена запрещена" >&2
    [ -z "$data" ] || echo "$data" | head -20 | sed 's/^/     /' >&2
    return 1
  fi
  echo "✓ данных нет — базу можно заменить пакетом с ПК (--replace-empty-prod)"
}

if [ "${1:-}" = "--check-target" ]; then
  # Только проверка, без пакета и без изменений: агент ПК запускает её до отправки данных.
  of_wait_db 120 || of_die "база не отвечает"
  check_replaceable
  exit $?
fi

BUNDLE="${1:-}"
shift || true
APP_URL_ARG=""
REPLACE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --url) APP_URL_ARG="${2:-}"; shift 2 ;;
    --replace-empty-prod) REPLACE=1; shift ;;
    *) of_die "неизвестный аргумент $1" ;;
  esac
done
[ -d "$BUNDLE" ] || of_die "использование: import-on-mac.sh <каталог пакета> [--replace-empty-prod] [--url https://…] | --check-target"
if [ -n "$APP_URL_ARG" ]; then
  case "$APP_URL_ARG" in https://*) ;; *) of_die "--url должен начинаться с https:// — в проде cookie secure, по HTTP вход не работает" ;; esac
fi
BUNDLE="$(cd "$BUNDLE" && pwd)"
cd "$OF_APP_DIR"
MODE_DB="$(of_db_mode)"

echo "→ 1. целостность пакета"
(cd "$BUNDLE" && shasum -a 256 -c MANIFEST.sha256 --quiet) || of_die "sha256 не сходится — пакет повреждён при передаче"
[ -f "$BUNDLE/db.dump" ] && [ -f "$BUNDLE/env.local" ] && [ -f "$BUNDLE/counts.txt" ] || of_die "в пакете нет db.dump, env.local или counts.txt"

echo "→ 2. база ($MODE_DB)"
of_wait_db 300 || of_die "база не отвечает — Docker Desktop запущен? (docker ps)"
of_pg_restore --list < "$BUNDLE/db.dump" > /dev/null || of_die "дамп из пакета не читается pg_restore"

exists="$(of_psql -d postgres -tAc "select 1 from pg_database where datname='$OF_PG_DB'" | tr -d '[:space:]')"
if [ "$exists" = "1" ]; then
  tables="$(of_psql -d "$OF_PG_DB" -tAc "select count(*) from information_schema.tables where table_schema='public'" | tr -d '[:space:]')"
  if [ "$tables" != "0" ]; then
    [ "$REPLACE" -eq 1 ] || of_die "база $OF_PG_DB уже содержит $tables таблиц — не трогаю. Свежую установку без данных заменить: --replace-empty-prod"
    check_replaceable || exit 1
    echo "→ 3. бэкап текущей базы перед заменой"
    bash "$HERE/of-backup.sh" | tail -4
  fi
fi

active="$(of_psql -d "$OF_PG_DB" -tAc "select count(*) from ozon_sync_jobs where status in ('pending','running')" 2>/dev/null | tr -d '[:space:]' || true)"
[ "${active:-0}" = 0 ] || of_die "идёт синк Ozon — дождаться окончания"

echo "→ 4. остановка приложения и синка на время замены"
of_service_stop app
of_service_stop ozon-sync

echo "→ 5. база $OF_PG_DB с нуля"
if [ "$MODE_DB" = brew ]; then
  # Роль приложения с паролем — только в режиме Homebrew; в Docker роль создаёт образ из POSTGRES_*.
  PG_PASS_FILE="$HOME/.of-pg-pass"
  [ -s "$PG_PASS_FILE" ] || (umask 077; openssl rand -hex 24 > "$PG_PASS_FILE")
  PG_PASS="$(cat "$PG_PASS_FILE")"
  role="$(of_psql -d postgres -tAc "select 1 from pg_roles where rolname='$OF_PG_APP_USER'" | tr -d '[:space:]')"
  verb=create; [ "$role" = "1" ] && verb=alter
  of_psql -d postgres -c "$verb role \"$OF_PG_APP_USER\" with login password '$PG_PASS'" > /dev/null
  DB_OWNER="$OF_PG_APP_USER"
  RESTORE_ROLE=(--role="$OF_PG_APP_USER")
else
  DB_OWNER="$(of_pg_user)"
  RESTORE_ROLE=()
fi
of_psql -d postgres -c "drop database if exists \"$OF_PG_DB\" with (force)" > /dev/null
of_psql -d postgres -c "create database \"$OF_PG_DB\" owner \"$DB_OWNER\" encoding 'UTF8' lc_collate 'C' lc_ctype 'C' template template0" > /dev/null
# Расширения ставит суперпользователь (vector — недоверенное), до восстановления.
for ext in vector uuid-ossp pgcrypto pg_trgm unaccent; do
  of_psql -d "$OF_PG_DB" -c "create extension if not exists \"$ext\"" > /dev/null
done

echo "→ 6. восстановление дампа"
set +e
if [ "${#RESTORE_ROLE[@]}" -gt 0 ]; then
  of_pg_restore -d "$OF_PG_DB" --no-owner --no-acl "${RESTORE_ROLE[@]}" < "$BUNDLE/db.dump" 2> "$BUNDLE/restore.log"
else
  of_pg_restore -d "$OF_PG_DB" --no-owner --no-acl < "$BUNDLE/db.dump" 2> "$BUNDLE/restore.log"
fi
rc=$?
set -e
# Ожидаемый шум: COMMENT ON EXTENSION требует владельца расширения; уже созданные расширения.
other="$(grep -c 'ERROR' "$BUNDLE/restore.log" || true)"
noise="$(grep 'ERROR' "$BUNDLE/restore.log" | grep -c -E 'must be owner of extension|already exists' || true)"
echo "   pg_restore: код $rc, ошибок $other (из них ожидаемых $noise) — $BUNDLE/restore.log"

echo "→ 7. сверка числа строк с ПК"
of_psql -d "$OF_PG_DB" -tA -F ' ' < "$HERE/table-counts.sql" > "$BUNDLE/counts.mac.txt"
tr -d '\r' < "$BUNDLE/counts.txt" > "$BUNDLE/counts.pc.txt"
if diff -u "$BUNDLE/counts.pc.txt" "$BUNDLE/counts.mac.txt" > "$BUNDLE/counts.diff"; then
  echo "✓ все таблицы совпали построчно ($(wc -l < "$BUNDLE/counts.pc.txt" | tr -d ' ') таблиц)"
else
  echo "✗ расхождения в числе строк — $BUNDLE/counts.diff (приложение остановлено, бэкап прежней базы — в $OF_BACKUP_DIR):" >&2
  head -40 "$BUNDLE/counts.diff" >&2
  exit 1
fi

echo "→ 8. .env.production"
# С ПК берём всё, кроме настроек конкретного сервера; они остаются от прода (или задаются заново).
LOCAL_KEYS='NODE_ENV|TZ|DATABASE_URL|APP_URL|NEXTAUTH_URL|FEATURE_[A-Z_]*|POSTGRES_[A-Z_]*|REDIS_[A-Z_]*|MINIO_[A-Z_]*|ADMINER_[A-Z_]*|SEED_ADMIN_[A-Z_]*|XRAY_SPOOL_PATH|OF_[A-Z_]*'
target="$OF_ENV_FILE"
(
  umask 077
  tmp="$target.import.$$"
  {
    echo "# Собрано import-on-mac.sh $(date '+%Y-%m-%d %H:%M') из .env.local ПК. Ключи шифрования — те же, что на ПК."
    tr -d '\r' < "$BUNDLE/env.local" | grep -Ev "^(export )?($LOCAL_KEYS)=" || true
    echo
    echo "# --- сервер (Mac)"
    if [ -f "$target" ]; then
      grep -E "^(export )?($LOCAL_KEYS)=" "$target" || true
    else
      [ -n "$APP_URL_ARG" ] || of_die "нет $target — нужен --url https://<адрес сервера>"
      echo "NODE_ENV=production"
      echo "TZ=Europe/Moscow"
      if [ "$MODE_DB" = brew ]; then
        echo "OF_DB_MODE=brew"
        echo "DATABASE_URL=postgresql://$OF_PG_APP_USER:$PG_PASS@127.0.0.1:$OF_PG_PORT/$OF_PG_DB"
      else
        of_die "режим Docker без $target: контейнер создан с паролем из него — восстановите файл из бэкапа"
      fi
      echo "FEATURE_OPEN_REGISTRATION=false"
      echo "FEATURE_ONBOARDING_WIZARD=false"
      echo "FEATURE_DEFAULT_PLAN=pro"
      echo "FEATURE_BILLING_MOCK=true"
    fi
  } > "$tmp"
  if [ -n "$APP_URL_ARG" ]; then
    grep -Ev '^(export )?(APP_URL|NEXTAUTH_URL)=' "$tmp" > "$tmp.2" || true
    printf 'APP_URL=%s\nNEXTAUTH_URL=%s\n' "$APP_URL_ARG" "$APP_URL_ARG" >> "$tmp.2"
    mv "$tmp.2" "$tmp"
  fi
  if [ -f "$target" ]; then cp -p "$target" "$target.before-import-$(date +%Y%m%d-%H%M%S)"; fi
  mv "$tmp" "$target"
  chmod 600 "$target"
)
for k in NEXTAUTH_SECRET INBOX_SECRET_KEY MARKETPLACE_SECRET_KEY DATABASE_URL; do
  grep -q "^$k=." "$target" || echo "⚠ в $target нет $k — без него не расшифруются ключи Ozon/почты, не будет сессий или базы"
done
echo "✓ $target (600); прежний — рядом, .env.production.before-import-*"

echo "→ 9. личные файлы"
if [ -f "$BUNDLE/SERVER.local.md" ]; then
  if [ -f "$OF_APP_DIR/SERVER.local.md" ]; then
    (umask 077; cp "$BUNDLE/SERVER.local.md" "$OF_APP_DIR/SERVER-pc.local.md")
    echo "✓ SERVER.local.md с ПК → SERVER-pc.local.md (свой паспорт сервера не затираю; вне git по маске *.local.md)"
  else
    (umask 077; cp "$BUNDLE/SERVER.local.md" "$OF_APP_DIR/SERVER.local.md")
    echo "✓ SERVER.local.md → $OF_APP_DIR"
  fi
fi
if [ -d "$BUNDLE/private" ] && [ -d "$HOME/of-private/.git" ]; then
  echo "  ~/of-private — клон приватного репозитория, файлы из пакета не копирую (git pull)"
elif [ -d "$BUNDLE/private" ]; then
  mkdir -p "$HOME/of-private" && chmod 700 "$HOME/of-private"
  cp -R "$BUNDLE/private/." "$HOME/of-private/"
  echo "✓ бизнес-файлы → ~/of-private"
fi

echo "→ 10. запуск"
bash "$HERE/install.sh" > /dev/null
of_service_start app
of_service_start ozon-sync
repo_n="$(of_migrations_repo)"
applied="$(of_migrations_applied)"
if body="$(of_health 120)"; then echo "✓ health: $body"; else echo "✗ health: $body" >&2; fi
echo
echo "Миграции: в репозитории $repo_n, в базе $applied."
if [ "$repo_n" != "$applied" ]; then
  echo "⚠ база с ПК отстаёт от кода. Применить после «да» владельца: bash deploy/macos/deploy.sh --migrate"
fi
echo "Пользователи и пароли теперь с ПК (администратор свежей установки заменён)."
echo "Пакет $BUNDLE содержит секреты: удалить после проверки (rm -rf), на ПК — тоже."
