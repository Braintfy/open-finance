# PURPOSE: Check the current worktree's index for private paths and common credential forms without printing matches.
"""Run directly or from the optional pre-commit hook. Independent review is still required."""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PRIVATE = re.compile(
    rb'(?:^|/)(?:\.env[^/]*|\.local(?:/|$)|\.openfinance-ozon-exports(?:/|$)|'
    rb'credentials[^/]*\.json|(?:id_rsa|id_ed25519)(?:\.|$)|of-backup-|ozon-[^/]+\.zip|'
    rb'secret[^/]*\.(?:json|ya?ml|env))|(?:\.local\.md|\.(?:pem|key|p12|pfx|db|dump|sqlite3?))$',
    re.I,
)
LIVE = re.compile(
    rb'-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|'
    rb'(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{24,}|AKIA[A-Z0-9]{16}|'
    rb'eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}|'
    rb'\b(?:postgres(?:ql)?|https?|redis)://[^/\s:@]+:[^/\s@]{6,}@|'
    rb'\b(?i:api[_-]?key|secret|password|token|client_secret)\b["\x27]?\s*[:=]\s*["\x27]'
    rb'[a-zA-Z0-9_./+=-]{16,}["\x27]'
)


def inspect_index(paths, diff):
    names = [path for path in paths.split(b'\0') if path]
    forbidden = sum(bool(PRIVATE.search(path)) for path in names)
    suspect = sum(bool(LIVE.search(line)) for line in diff.splitlines()
                  if line.startswith(b'+') and not line.startswith(b'+++ b/'))
    return len(names), forbidden, suspect


def git(*args):
    return subprocess.run(['git', 'diff', '--cached', '--no-ext-diff', '--no-textconv',
                           '--no-renames', '--diff-filter=ACMRT', *args, '--'],
                          cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True).stdout


def main():
    try:
        paths = git('--name-only', '-z')
        count, private, values = inspect_index(paths, git('--no-color', '-U0'))
    except (OSError, subprocess.CalledProcessError):
        print('Cannot read the staged diff.', file=sys.stderr)
        return 2
    print(f'Staged paths: {count}. Private paths: {private}. Suspect additions: {values}.')
    if private or values:
        print('Inspect the staged changes privately before committing.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
