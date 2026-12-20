#!/bin/bash
# PURPOSE: Рутина обновления Open Finance на macOS-сервере: git fetch → гейт миграций →
# git pull → install → build → (миграции, только с --migrate) → рестарт → health.
#
#   bash deploy/macos/deploy.sh                  полный цикл; есть новые миграции → остановка ДО pull
#   bash deploy/macos/deploy.sh --migrate        то же с применением миграций (бэкап → db:migrate →
#                                                векторные индексы). Только после «да» владельца
#   bash deploy/macos/deploy.sh --restart-only   только рестарт приложения + health
#   bash deploy/macos/deploy.sh --during-sync    не ждать окончания синка Ozon
#
# С другой машины: ssh <пользователь>@of-server.local 'bash ~/srv/open-finance/deploy/macos/deploy.sh'
# Прод-каталог (~/srv/open-finance) — чистый клон: только git pull, правок руками нет.
# Повторный запуск безопасен (идемпотентно). Канон рутины — скил .claude/skills/of-deploy-mac.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

RESTART_ONLY=0
DURING_SYNC=0
MIGRATE=0
for a in "$@"; do
  case "$a" in
    --restart-only) RESTART_ONLY=1 ;;
    --during-sync) DURING_SYNC=1 ;;
    --migrate) MIGRATE=1 ;;
    *) of_die "неизвестный флаг $a" ;;
  esac
done

cd "$OF_APP_DIR"
[ -f "$OF_ENV_FILE" ] || of_die "нет $OF_ENV_FILE"
[ ! -e .env.local ] || of_die ".env.local в прод-каталоге перебивает .env.production — удалить"

# Два деплоя одновременно (агенты с разных машин) сломали бы сборку друг другу.
mkdir -p "$OF_STATE_DIR"
LOCK="$OF_STATE_DIR/deploy.lock"
mkdir "$LOCK" 2>/dev/null || of_die "уже идёт другой деплой ($LOCK; если это ошибка — rmdir $LOCK)"

APP_STOPPED=0
on_fail() {
  if [ "$APP_STOPPED" -eq 1 ]; then
    echo "✗ деплой прерван при остановленном приложении. Починить и повторить deploy.sh;" >&2
    echo "  вернуть прежнюю сборку нельзя (next build очищает .next) — откат: скил of-deploy-mac §4" >&2
  fi
}
trap 'rc=$?; [ "$rc" -eq 0 ] || on_fail; rmdir "$LOCK" 2>/dev/null || true' EXIT

check_health() {
  local body want
  want="$(grep -m1 -o '^## \[[0-9.]*\]' CHANGELOG.md | tr -d '#[] ')"
  if body="$(of_health 120)"; then
    echo "✓ health: $body"
    case "$body" in *"\"version\":\"$want\""*) ;; *) echo "⚠ версия в health не совпала с CHANGELOG ($want) — сборка старая?" ;; esac
  else
    echo "✗ health не ответил db ok за 2 минуты: $body" >&2
    echo "  логи: ls -lt $OF_LOG_DIR | head; tail -50 $OF_LOG_DIR/app-$(date +%Y%m%d).log" >&2
    return 1
  fi
  if [ "$(of_https_mode)" = caddy ]; then
    bash "$HERE/check-https.sh"
  fi
}

sync_guard() {
  [ "$DURING_SYNC" -eq 0 ] || return 0
  local active state
  # A timer process may have passed its due check but not yet inserted its job.
  if [ -f "$(of_launchd_plist ozon-sync)" ]; then
    state="$(launchctl print "$(of_launchd_domain)/$OF_LABEL_PREFIX.ozon-sync" 2>/dev/null |
      awk -F " = " '/^[[:space:]]+state = / && !s {s=$2} END {print s}')" ||
      of_die "не удалось проверить таймер Ozon"
    case "$state" in
      "not running"|waiting) ;;
      *) of_die "таймер Ozon занят или его состояние неизвестно" ;;
    esac
  fi
  # Never interpret an unavailable database as an empty queue.
  active="$(of_psql -X -w -d "$OF_PG_DB" -v ON_ERROR_STOP=1 -qAt -c "
    BEGIN READ ONLY; SET LOCAL statement_timeout='10s';
    select count(*) from ozon_sync_jobs where status in ('pending','running');
    COMMIT;" 2>/dev/null)" || of_die "не удалось проверить очередь Ozon"
  [ "$active" = 0 ] || of_die "очередь Ozon занята или не удалось определить её состояние"
}

if [ "$RESTART_ONLY" -eq 1 ]; then
  sync_guard
  of_service_restart app
  check_health
  exit 0
fi

of_wait_db 300 || of_die "база не отвечает ($(of_db_mode)) — Docker Desktop запущен?"
[ -z "$(git status --porcelain --untracked-files=no)" ] || of_die "в прод-каталоге есть правки (git status) — прод только тянет из git"

# --- 1. Гейт миграций ДО pull: синк Ozon запускает tsx прямо из исходников,
# и новый код на старой схеме сломался бы уже ночью.
git fetch --quiet origin
branch="$(git rev-parse --abbrev-ref HEAD)"
target="origin/$branch"
repo_n="$(git show "$target:drizzle/meta/_journal.json" | grep -c '"tag"')"
applied="$(of_migrations_applied)"
[ -n "$applied" ] || of_die "не удалось прочитать журнал миграций в базе"
before="$(git rev-parse --short HEAD)"
echo "→ код: $before → $(git rev-parse --short "$target"); миграций в репозитории $repo_n, в базе $applied"
PENDING=0
[ "$repo_n" -gt "$applied" ] && PENDING=1
if [ "$PENDING" -eq 1 ] && [ "$MIGRATE" -eq 0 ]; then
  cat <<EOF

⚠ Есть неприменённые миграции ($applied → $repo_n). Ничего не менял: код, сборка и база прежние.
  Миграции применяются только после явного «да» владельца (скил of-db-migrate), затем:

    bash deploy/macos/deploy.sh --migrate

  Скрипт сам сделает бэкап, применит миграции и векторные индексы, перезапустит приложение.
EOF
  exit 3
fi

sync_guard

# --- 2. Код и зависимости
git pull --ff-only --quiet
# NODE_ENV=production в окружении выкинул бы devDependencies, без них сборка не пройдёт.
(unset NODE_ENV; pnpm install --frozen-lockfile)

# A manual job can start while the app is still serving the previous release.
sync_guard
# --- 3. Сборка. Приложение остановлено: next build перезаписывает .next под живым процессом.
of_service_stop app
APP_STOPPED=1
(
  of_load_env
  export NODE_ENV=production
  # NEXT_PUBLIC_* вшиваются в бандл на сборке — окружение прода нужно уже здесь.
  pnpm build
)

# --- 4. Миграции (порядок из of-db-migrate: бэкап → migrate → индексы → сразу рестарт)
if [ "$PENDING" -eq 1 ]; then
  echo "→ бэкап перед миграциями"
  bash "$HERE/of-backup.sh" | tail -3
  echo "→ pnpm db:migrate ($applied → $repo_n)"
  # drizzle.config.ts читает .env.local/.env, а DATABASE_URL из окружения важнее — экспортируем прод.
  ( of_load_env; pnpm db:migrate )
  of_psql -d "$OF_PG_DB" -q < drizzle/init/02-vector-indexes.sql
  echo "✓ миграции: в базе $(of_migrations_applied)"
fi

# --- 5. Службы (шаблоны могли измениться) и рестарт
if [ "$(of_launchd_domain)" = system ]; then
  of_service_start app
  echo "  службы — LaunchDaemons: если менялись deploy/macos/launchd/*.plist — sudo bash deploy/macos/install.sh --system"
else
  bash "$HERE/install.sh" > /dev/null
  of_service_start app
fi
APP_STOPPED=0
check_health
echo "✓ деплой $before → $(git rev-parse --short HEAD) завершён"
