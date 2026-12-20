#!/usr/bin/env bash
# PURPOSE: Optionally install the local staged-data check. No network or memory synchronization.
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
cd "$root"
if [[ "$#" -gt 1 || ( "$#" -eq 1 && "$1" != "--check" ) ]]; then
  echo "usage: bash scripts/install-hooks.sh [--check]" >&2
  exit 2
fi
if [[ "$#" -eq 1 ]]; then
  for py in python3 python; do
    if "$py" -c 'import sys; sys.exit(sys.version_info < (3,10))' </dev/null >/dev/null 2>&1; then
      exec "$py" -B -X utf8 tools/check_staged.py
    fi
  done
  echo "Python 3.10+ required." >&2
  exit 1
fi
if git config --get core.hooksPath >/dev/null; then
  echo "Custom hooksPath is managed separately. Use --check." >&2
  exit 1
fi
hook="$(git rev-parse --git-path hooks)/pre-commit"
if [[ -e "$hook" || -L "$hook" ]]; then
  echo "Existing pre-commit hook preserved. Use --check." >&2
  exit 1
fi
set -o noclobber
cat >"$hook" <<'HOOK'
#!/usr/bin/env bash
# PURPOSE: Run the worktree-local guard, including when another branch shares this hook.
set -eu
cd "$(git rev-parse --show-toplevel)"
if [[ ! -f tools/check_staged.py ]]; then
  echo "Staged check missing in this branch. Review the shared hook." >&2
  exit 1
fi
exec bash scripts/install-hooks.sh --check
HOOK
chmod +x "$hook"
echo "Installed the staged-data check. The pre-push hook is unchanged."
