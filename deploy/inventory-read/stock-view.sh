#!/bin/sh
# PURPOSE: The read account has no interactive shell. Only a forced, commandless session reads the snapshot.
set -efu
[ "$#" = 2 ] && [ "$1" = -c ] && [ "$2" = stock-only ] || exit 126
[ -z "${SSH_ORIGINAL_COMMAND:-}" ] && [ -z "${SSH_TTY:-}" ] || exit 126
exec /usr/bin/cat /var/lib/of-stock-view/snapshot/stock.json
