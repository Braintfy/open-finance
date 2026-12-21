#!/bin/bash
# PURPOSE: Poll only the pinned read-only site projection, independently from Ozon sync.
set -euo pipefail
umask 077
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
cd "$OF_APP_DIR"
[ ! -e "$OF_STATE_DIR/deploy.lock" ] || exit 0
[ -f "$HOME/.openfinance-sites/restoremind/tenant.json" ] || exit 1
of_load_env
export NODE_ENV=production
exec "$OF_APP_DIR/node_modules/.bin/tsx" scripts/sync-site-stock.ts
