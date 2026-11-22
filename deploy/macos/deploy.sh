#!/bin/bash
# PURPOSE: Рутина обновления Open Finance на macOS-сервере: git pull → install →
# build → проверка миграций → рестарт → health. Миграции НЕ запускает (жёсткое
# правило проекта): если они есть, останавливается ДО рестарта и печатает команды.
#
#   bash deploy/macos/deploy.sh                  полный цикл
#   bash deploy/macos/deploy.sh --restart-only   только рестарт + health (после миграции)
#   bash deploy/macos/deploy.sh --during-sync    не ждать окончания синка Ozon
#
# Прод-каталог (~/srv/open-finance) — чистый клон: только git pull, правок руками нет.
# Канон рутины — скил .claude/skills/of-deploy-mac/SKILL.md.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"

RESTART_ONLY=0
DURING_SYNC=0
for a in "$@"; do
  case "$a" in
    --restart-only) RESTART_ONLY=1 ;;
    --during-sync) DURING_SYNC=1 ;;
    *) of_die "неизвестный флаг $a" ;;
  esac
done

cd "$OF_APP_DIR"
[ -f .env.production ] || of_die "нет .env.production в $OF_APP_DIR"
[ ! -e .env.local ] || of_die ".env.local в прод-каталоге перебивает .env.production — удалить"

health() {
  local i
  for i in $(seq 1 30); do
    if curl -fsS --max-time 3 "http://127.0.0.1:${PORT:-3000}/api/health" 2>/dev/null | grep -q '"db":"ok"'; then
      echo "✓ health: приложение и база отвечают"
      return 0
    fi
    sleep 2
  done
  echo "✗ health не ответил за минуту — смотреть логи: ls -lt $OF_LOG_DIR | head" >&2
  return 1
}

restart() {
  # Graceful shutdown у приложения нет: рестарт посреди синка рвёт job.
  if [ "$DURING_SYNC" -eq 0 ]; then
    local active
    active="$(of_psql -d "$OF_PG_DB" -tAc "select count(*) from ozon_sync_jobs where status in ('pending','running')" 2>/dev/null || echo 0)"
    [ "$active" = "0" ] || of_die "идёт синк Ozon ($active job) — дождаться или запустить с --during-sync"
  fi
  sudo launchctl print system/local.openfinance.app > /dev/null 2>&1 \
    || of_die "служба local.openfinance.app не установлена — sudo bash deploy/macos/install-launchd.sh"
  sudo launchctl kickstart -k system/local.openfinance.app
  health
}

if [ "$RESTART_ONLY" -eq 1 ]; then restart; exit 0; fi

[ -z "$(git status --porcelain --untracked-files=no)" ] || of_die "в прод-каталоге есть правки (git status) — прод только тянет из git"
before="$(git rev-parse --short HEAD)"
git pull --ff-only
after="$(git rev-parse --short HEAD)"
echo "→ код: $before → $after"

pnpm install --frozen-lockfile

# NEXT_PUBLIC_* вшиваются в бандл на сборке — окружение нужно уже здесь.
(
  of_load_env "$OF_APP_DIR/.env.production"
  export NODE_ENV=production
  pnpm build
)

read -r repo applied <<< "$(of_migrations_pending)"
if [ "$applied" = "?" ] || [ "$repo" -gt "$applied" ]; then
  cat <<EOF

⚠ Миграции: в репозитории $repo, применено в базе $applied. Агент их сам не запускает.
  Рестарт НЕ выполнен: старый код продолжает работать на старой схеме.
  Владельцу (или агенту после явного «да» в этой сессии):

    bash deploy/macos/of-backup.sh
    cd $OF_APP_DIR && (. deploy/macos/lib.sh && of_load_env .env.production && pnpm db:migrate)
    bash deploy/macos/deploy.sh --restart-only

  Порядок «бэкап → миграция → сразу рестарт» — из скила of-db-migrate.
EOF
  exit 3
fi

restart
