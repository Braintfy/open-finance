#!/bin/bash
# PURPOSE: Проверяет HTTPS и вход по закладке без сессии через действующий Caddy на Mac.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"

ca="$OF_STATE_DIR/of-server-root-ca.crt"
origin="https://localhost"
path="/app/marketplaces/ozon"
login="/login?next=%2Fapp%2Fmarketplaces%2Fozon"
check_url() {
  curl -q --noproxy '*' --cacert "$ca" --max-time 10 -sS -o /dev/null -w "$1" "$origin$2"
}

# Не следуем по непроверенному Location. curl раскрывает относительный адрес
# относительно запрошенного URL, поэтому здесь виден и ошибочный порт Next.
redirect="$(check_url '%{http_code} %{redirect_url}' "$path")"
[ "$redirect" = "307 $origin$login" ] \
  || of_die "Ссылка на Ozon должна вести на /login того же HTTPS-сервера. Проверьте Caddyfile и перезапуск Caddy."
[ "$(check_url '%{http_code}' "$login")" = 200 ] \
  || of_die "Страница входа недоступна по HTTPS"
echo "✓ HTTPS, переход на вход с сохранением пути Ozon, страница входа 200"
