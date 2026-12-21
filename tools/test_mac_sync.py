# // PURPOSE: Test the Mac launchd daily Ozon gate without loading secrets or making API calls.
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1] / 'deploy' / 'macos'
BASH = (Path(os.environ['ProgramFiles']) / 'Git/bin/bash.exe'
        if os.name == 'nt' else shutil.which('bash'))

LIB = r"""
OF_APP_DIR="$PWD"
OF_STATE_DIR="$PWD/state"
of_die() { echo "$*" >&2; exit 1; }
of_msk_date() { echo "$MOCK_DATE"; }
of_msk_hour() { echo "$MOCK_HOUR"; }
of_prune_logs() { :; }
of_wait_db() { [ "$MOCK_DB" = 1 ]; }
of_load_env() { :; }
of_log_sink() { cat; }
date() { [ "$1" = +%s ] && echo 1800000000; }
sleep() { command sleep .03; }
nice() {
  echo "$*" >> "$OF_STATE_DIR/calls"
  return "$MOCK_RC"
}
"""


class DailyGate(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix='mac-sync-')
        self.addCleanup(folder.cleanup)
        self.root = root = Path(folder.name)
        state = root / 'state'
        state.mkdir()
        self.calls = state / 'calls'
        self.last = state / 'ozon-sync.last'
        self.attempts = state / 'ozon-sync.attempts'
        (root / 'lib.sh').write_bytes(LIB.encode())
        (root / 'of-run.sh').write_bytes((SOURCE / 'of-run.sh').read_bytes().replace(b'\r\n', b'\n'))

    def invoke(self, rc=0, *args, hour=5, day='20261201', result=None, db=True):
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            'PATH', 'SYSTEMROOT', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
            'COMSPEC', 'TEMP', 'TMP', 'PROGRAMFILES',
        }}
        env.update(MOCK_DATE=day, MOCK_RC=str(rc), MOCK_HOUR=str(hour), MOCK_DB=str(int(db)))
        p = subprocess.run([BASH, '--noprofile', '--norc', 'of-run.sh', 'ozon-sync', *args],
                           cwd=self.root, capture_output=True, timeout=12, env=env)
        self.assertEqual(p.returncode, rc if result is None else result,
                         (p.stdout + p.stderr).decode('utf-8', 'replace'))

    def test_gate_and_retry(self):
        self.invoke(hour=4)
        self.assertFalse(self.calls.exists())
        self.invoke(db=False, result=1)
        self.assertFalse(self.calls.exists())
        self.invoke(2)
        self.invoke(3)
        self.assertFalse(self.last.exists())
        self.assertFalse(self.attempts.exists())
        self.invoke(1)
        self.assertFalse(self.last.exists())
        self.assertEqual(self.attempts.read_text().strip(), '20261201 1')
        self.invoke()
        self.invoke(hour=10)
        self.assertEqual(self.last.read_text().strip(), '20261201')
        lines = self.calls.read_text().splitlines()
        self.assertEqual(len(lines), 4)
        self.assertTrue(all('--strict --take-over-stale' in line for line in lines))
        self.assertTrue(all('--deadline=1800003480' in line for line in lines))

    def test_mixed_busy_runs_count_towards_cap(self):
        # The CLI returns 3 only when every shop was busy, 1 for mixed complete/busy.
        for code in (3, 1, 3, 1, 1):
            self.invoke(code)
        self.invoke(result=1)
        self.assertEqual(self.attempts.read_text().strip(), '20261201 3')
        self.assertEqual(len(self.calls.read_text().splitlines()), 5)
        self.assertFalse(self.last.exists())

    def test_cap_and_new_day(self):
        for code in (1, 143, 1):
            self.invoke(code)
        self.invoke(result=1)
        self.assertEqual(self.attempts.read_text().strip(), '20261201 3')
        self.assertEqual(len(self.calls.read_text().splitlines()), 3)
        self.invoke(0, '--now')
        self.assertFalse(self.last.exists())
        self.invoke(1, day='20261202')
        self.assertEqual(self.attempts.read_text().strip(), '20261202 1')
        self.invoke(day='20261202')
        self.assertEqual(self.last.read_text().strip(), '20261202')
        self.assertEqual(len(self.calls.read_text().splitlines()), 6)

    def test_deploy_checks_timer_and_sql(self):
        deploy = (SOURCE / 'deploy.sh').read_text(encoding='utf8')
        guard = deploy[deploy.index('sync_guard() {'):deploy.index('\n}\n', deploy.index('sync_guard() {')) + 3]
        self.assertNotIn('git ', guard)
        script = r"""
set -euo pipefail
DURING_SYNC=0 OF_LABEL_PREFIX=demo
of_die() { exit 5; }
of_launchd_plist() { echo ./lib.sh; }
of_launchd_domain() { echo demo; }
launchctl() { printf '\tstate = %s\n' "$STATE"; }
of_psql() {
  [[ "$*" = *'BEGIN READ ONLY;'* && "$*" = *'statement_timeout'* ]] || exit 2
  printf '%s\n' "$QUEUE"
  return "$EXIT_CODE"
}
OF_PG_DB=fixture
""" + guard + r"""
STATE='not running' QUEUE=0 EXIT_CODE=0
sync_guard
for test in running database unknown busy; do
  case "$test" in
    running) STATE=running ;;
    database) STATE='not running'; EXIT_CODE=1 ;;
    unknown) EXIT_CODE=0; QUEUE='' ;;
    busy) QUEUE=1 ;;
  esac
  rc=0
  (sync_guard) || rc=$?
  [ "$rc" = 5 ] || exit 1
done
"""
        proc = subprocess.run([BASH, '--noprofile', '--norc', '-s'], cwd=self.root,
                              input=script.encode(), capture_output=True, timeout=8)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_deploy_defers_sync(self):
        (self.root / 'state/deploy.lock').mkdir()
        self.invoke(result=3)
        self.invoke(0, '--now', result=3)
        self.assertFalse(self.calls.exists())
        self.assertFalse(self.last.exists())
        self.assertFalse(self.attempts.exists())

    def test_recovery_only_after_exhaustion(self):
        self.invoke(0, '--recover-daily', result=1)
        self.assertFalse(self.calls.exists())
        self.attempts.write_bytes(b'20261201 3\n')
        self.invoke(0, '--recover-daily', '--dry-run', result=1)
        self.invoke(0, '--recover-daily', '--account=a', result=1)
        self.invoke(0, result=1)
        self.assertFalse(self.calls.exists())
        self.invoke(1, '--recover-daily')
        self.invoke(3, '--recover-daily')
        self.assertFalse(self.last.exists())
        self.assertEqual(self.attempts.read_text().strip(), '20261201 3')
        self.invoke(0, '--recover-daily')
        self.assertEqual(self.last.read_text().strip(), '20261201')
        self.invoke(0, '--recover-daily')
        self.invoke(0)
        calls = self.calls.read_text()
        self.assertEqual(calls.count('--strict --take-over-stale --deadline='), 3)
        self.assertNotIn('recover-daily', calls)

    def test_manual_checks_never_stamp(self):
        self.invoke(0, '--dry-run')
        self.invoke(0, '--now', '--dry-run', hour=1)
        self.invoke(1, '--now')
        self.assertFalse(self.last.exists())
        self.assertFalse(self.attempts.exists())
        self.assertEqual(self.calls.read_text().count('--dry-run'), 2)


if __name__ == '__main__':
    unittest.main()
