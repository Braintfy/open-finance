#!/usr/bin/env bash
# PURPOSE: Pass the PreToolUse event on stdin. Emit only static KB and domain pointers.
# This is advisory. Never change permissions, log event content or block a tool.
set -u
root="$(cd "$(dirname "$0")/.." && pwd)" || exit 0
for py in python3 python; do
  if "$py" -c 'import sys; sys.exit(sys.version_info < (3,10))' </dev/null >/dev/null 2>&1; then
    "$py" -B -X utf8 "$root/tools/kb.py" hook 2>/dev/null || true
    break
  fi
done
