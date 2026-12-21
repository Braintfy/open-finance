# // PURPOSE: Exercise both Mac status entry points offline with synthetic files and command mocks.
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

SOURCE = Path(__file__).resolve().parents[1] / "deploy" / "macos"
if os.name == "nt":
    BASH = Path(os.environ["ProgramFiles"]) / "Git" / "bin" / "bash.exe"
else:
    BASH = shutil.which("bash")

MOCKS = r"""
set -eu
node_bin="$(node -p process.execPath)"
if command -v cygpath >/dev/null; then node_bin="$(cygpath -u "$node_bin")"; fi
node() { "$node_bin" "$@"; }
export HOME="$PWD" OF_APP_DIR="$PWD" OF_STATE_DIR="$PWD/state" OF_LOG_DIR="$PWD/logs"
export OF_BACKUP_DIR="$PWD/archives" OF_DB_MODE=docker POSTGRES_USER=fixture
export XRAY_SPOOL_PATH="$PWD/state/xray/config.json"
bad() { echo "PRIVATE_SENTINEL" >&2; return 1; }
docker() {
  if [ "$1" = inspect ]; then
    [ "$2 $3" = '-f {{.State.Running}}' ] || { bad; return 1; }
    if [ "$4" = "${OFFLINE:-}" ]; then echo false; else echo true; fi
    return
  fi
  [[ "$*" = 'exec -i openfinance-postgres psql '* && "$*" = *' -X -w '* &&
     "$*" = *'BEGIN READ ONLY;'* && "$*" = *"statement_timeout"* &&
     "$*" = *'drizzle.__drizzle_migrations'* && "$*" = *'ozon_sync_jobs'* ]] || { bad; return 1; }
  if IFS= read -r ignored; then bad; return 1; fi
  if [ "${SQL_ERROR:-}" ]; then echo PRIVATE_SENTINEL; bad; return 1; fi
  printf '%s|%s|%s|%s\n' "${COUNT:-2}" "${STAMP:-1700000001000}" "$HASH" "${SYNC:-f}"
}
launchctl() {
  [ "$1" = print ] || { bad; return 1; }
  local job="${2##*.}" state=running code=0
  if [ "$job" = "${UNLOADED:-}" ]; then bad; return 1; fi
  case "$job" in ozon-sync|backup) state="not running" ;; esac
  if [ "$job" = "${STOPPED:-}" ]; then state="not running"; fi
  if [ "$job" = "${BUSY:-}" ]; then state=running; fi
  if [ "$job" = "${LAST_ERROR:-}" ]; then code=2; fi
  if [ "$job" = "${UNTESTED:-}" ]; then code="(never exited)"; fi
  printf '\tstate = %s\n\tlast exit code = %s\n\t\tstate = active\n\tenvironment = PRIVATE_SENTINEL\n' "$state" "$code"
}
curl() {
  local url="${!#}" slug
  [[ "$1" = -q && "$*" = *'--noproxy *'* && "$*" = *'--max-time'* &&
     "$*" != *' -L '* && "$*" != *' -k '* ]] || { bad; return 1; }
  if [ "$url" = http://127.0.0.1:3000/api/health ]; then
    printf '{"service":"open-finance","status":"ok","version":"%s","db":"%s","extra":"PRIVATE_SENTINEL"}\n%s' \
      "${VERSION:-7.4.9}" "${DB:-ok}" "${HTTP:-200}"
    return
  fi
  [[ "$*" = *'--cacert '* && "$*" = *' -o /dev/null '* ]] || { bad; return 1; }
  for slug in ozon transfer transfer/export; do
    encoded="$slug"
    if [ "$slug" = transfer/export ]; then encoded="transfer%2Fexport"; fi
    if [ "$url" = "https://localhost/app/marketplaces/$slug" ]; then
      if [ "${REDIRECT:-}" = "$slug" ]; then echo '307 https://wrong.invalid/PRIVATE_SENTINEL'
      else echo "307 https://localhost/login?next=%2Fapp%2Fmarketplaces%2F$encoded"; fi
      return
    fi
    if [ "$url" = "https://localhost/login?next=%2Fapp%2Fmarketplaces%2F$encoded" ]; then
      if [ "${LOGIN:-}" = "$slug" ]; then echo 502; else echo 200; fi
      return
    fi
  done
  bad
}
du() { printf '%s\tPRIVATE_SENTINEL\n' "${LOG_KB:-100}"; }
pgrep() { [ "$*" = '-x xray' ] && [ -n "${XRAY:-}" ]; }
"""


class MacStatus(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory(prefix="mac-status-")
        self.addCleanup(sandbox.cleanup)
        self.root = Path(sandbox.name)
        for subdir in ("deploy/macos", "drizzle/meta", "archives", "state", "logs"):
            (self.root / subdir).mkdir(parents=True)
        for script in ("lib.sh", "status.sh"):
            shutil.copyfile(SOURCE / script, self.root / "deploy/macos" / script)
        (self.root / "CHANGELOG.md").write_bytes(b"# Test\n## [7.4.9]\n## [1.0.0]\n")
        entries = [{"when": 1700000000000, "tag": "old"}, {"when": 1700000001000, "tag": "new"}]
        (self.root / "drizzle/meta/_journal.json").write_text(json.dumps({"entries": entries}))
        sql = b"select 1;\n"
        (self.root / "drizzle/new.sql").write_bytes(sql)
        self.digest = hashlib.sha256(sql).hexdigest()
        self.archive = self.root / "archives/of-backup-20250101-010000.tar.gpg"
        self.archive.write_bytes(b"synthetic")
        self.due = (datetime.now(timezone.utc) - timedelta(minutes=165)).date().isoformat()
        self.stamp = self.root / "state/ozon-sync.last"
        self.stamp.write_bytes((self.due + "\n").encode())

    def probe(self, streamed=False, expected=0, **overrides):
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "PATH", "SYSTEMROOT", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
            "COMSPEC", "TEMP", "TMP", "VOLTA_HOME", "PROGRAMFILES",
        }}
        env.update(HASH=self.digest)
        env.update(overrides)
        script = MOCKS
        if streamed:
            script += (SOURCE / "status.sh").read_text(encoding="utf-8") + "\necho STREAM_OK\n"
        else:
            script += ". deploy/macos/status.sh\n"
        result = subprocess.run(
            [BASH, "--noprofile", "--norc", "-s"], cwd=self.root, env=env,
            input=script, text=True, encoding="utf-8", capture_output=True, timeout=20,
        )
        output = result.stdout + result.stderr
        self.assertNotIn("PRIVATE_SENTINEL", output)
        self.assertEqual(result.returncode, expected, output)
        if expected:
            self.assertIn("FAIL", output)
        return output

    def test_checkout_and_stream_are_read_only(self):
        def snapshot():
            return {p: (p.stat().st_mtime_ns, p.read_bytes() if p.is_file() else None)
                    for p in self.root.rglob("*")}

        before = snapshot()
        for streamed in (False, True):
            result = self.probe(streamed)
            self.assertEqual(streamed, "STREAM_OK" in result)
            self.assertNotIn("WARN", result)
            for label in ("health 7.4.9", "migrations 2", "HTTPS ozon", "HTTPS transfer", "HTTPS transfer/export",
                          "backup loaded", "ozon-sync loaded", "app running", "awake running"):
                self.assertIn(label, result)
        self.assertEqual(before, snapshot())

    def test_failures(self):
        for key, value in [
            ("VERSION", "1.0.0"), ("DB", "error"), ("HTTP", "503"), ("COUNT", "3"),
            ("STAMP", "1700000000999"), ("HASH", "0" * 64), ("SQL_ERROR", "1"),
            ("STOPPED", "app"), ("STOPPED", "awake"), ("UNLOADED", "ozon-sync"),
            ("LAST_ERROR", "backup"), ("UNTESTED", "ozon-sync"),
            ("OFFLINE", "openfinance-postgres"), ("OFFLINE", "openfinance-caddy"),
            ("REDIRECT", "ozon"), ("REDIRECT", "transfer"), ("LOGIN", "ozon"), ("LOGIN", "transfer"), ("REDIRECT","transfer/export"),
        ]:
            with self.subTest(key=key, value=value):
                self.probe(expected=1, **{key: value})

    def test_export_cache_read_only(self):
        cache=self.root / ".openfinance-ozon-exports"
        cache.mkdir(mode=0o700)
        part=cache / ("ozon-" + "0"*36 + ".part")
        part.write_bytes(b"PRIVATE_SENTINEL")
        os.utime(part,(1,1))
        result=self.probe()
        self.assertIn("export cache contains expired",result)
        self.assertIn("export in progress",result)
        self.assertEqual(part.read_bytes(),b"PRIVATE_SENTINEL")

    def test_private_product_versions_do_not_expire(self):
        folder = self.root / ".openfinance-ozon-history"
        folder.mkdir(mode=0o700)
        key = "d" * 64 + "-" + "1" * 36
        part = folder / (key + ".zip")
        part.write_bytes(b"PRIVATE_SENTINEL")
        part.chmod(0o600)
        os.utime(part, (1, 1))
        result = self.probe()
        self.assertIn("incomplete product archive pair", result)
        self.assertNotIn(key, result)
        meta = folder / (key + ".json")
        meta.write_bytes(b"PRIVATE_SENTINEL")
        meta.chmod(0o600)
        result = self.probe()
        self.assertIn("product versions 1", result)
        self.assertNotIn("WARN", result)
        self.assertEqual(part.read_bytes(), b"PRIVATE_SENTINEL")

    def test_missed_sync_is_visible_after_successful_hourly_tick(self):
        self.stamp.write_bytes(b"1999-12-31\n")
        (self.root / "state/ozon-sync.attempts").write_bytes((self.due + " 3\n").encode())
        result = self.probe()
        self.assertIn("daily sync not confirmed", result)
        self.assertIn("unsuccessful scheduled attempts 3 of 3", result)
        self.stamp.write_bytes((self.due + "\n").encode())
        self.assertNotIn("unsuccessful scheduled attempts", self.probe())

    def test_warnings(self):
        (self.root / "state/deploy.lock").mkdir()
        (self.root / "archives/of-backup-20250102-010000.tar.partial").write_bytes(b"partial")
        (self.root / "archives/of-backup-20250102-020000.tar").touch()
        stale = time.time() - 37 * 3600
        os.utime(self.archive, (stale, stale))
        result = self.probe(SYNC="t", BUSY="backup", LOG_KB="1258292", XRAY="1")
        for warning in ("deploy lock", "sync pending", "timer running", "logs exceed",
                        "no completed backup", "spool unavailable"):
            self.assertIn(warning, result)
        for index in range(15):
            (self.root / f"archives/of-backup-20250102-0100{index:02}.tar").write_bytes(b"fixture")
        result = self.probe(LOG_KB="1258291")
        self.assertIn("completed backups 16", result)
        self.assertIn("retention of 14", result)
        self.assertNotIn("no completed backup", result)
        self.assertNotIn("logs exceed", result)
        self.assertNotIn("spool", result)


if __name__ == "__main__":
    unittest.main()
