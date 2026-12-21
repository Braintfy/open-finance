#!/bin/bash
# PURPOSE: Read-only Mac preflight. Run in the checkout or pipe to bash -s there.
# Bash 3.2. Only fixed labels and validated metadata may reach stdout.
set +x
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-deploy/macos/status.sh}")" && pwd)" || exit 1
. "$HERE/lib.sh" || exit 1

failed=0
fail() { printf 'FAIL %s\n' "$1"; failed=1; }
warn() { printf 'WARN %s\n' "$1"; }
ok()   { printf 'OK   %s\n' "$1"; }

check_health() {
  case "$OF_PORT" in ''|*[!0-9]*) return 1 ;; esac
  curl -q --noproxy '*' --max-time 7 --max-filesize 16384 -fsS -w '\n%{http_code}' \
    "http://127.0.0.1:$OF_PORT/api/health" | node -e '
    const fs = require("fs");
    const version = fs.readFileSync("CHANGELOG.md", "utf8").match(/^##\s*\[?(\d+\.\d+\.\d+)\]?/m)[1];
    const input = fs.readFileSync(0, "utf8");
    if (!input.endsWith("\n200")) process.exit(1);
    const body = JSON.parse(input.slice(0, -4));
    if (body.service !== "open-finance" || body.status !== "ok" ||
        body.db !== "ok" || body.version !== version) process.exit(1);
    console.log("OK   health " + version + ", db ok");
  '
}

check_journal() {
  local expected actual
  # Compare the tip, not hashes of historical migrations that predate the baseline.
  expected="$(node -e '
    const fs = require("fs");
    const {entries} = JSON.parse(fs.readFileSync("drizzle/meta/_journal.json", "utf8"));
    const {when, tag} = entries[entries.length - 1];
    if (!Array.isArray(entries) || !Number.isSafeInteger(when) || when <= 0 ||
        !/^[a-zA-Z0-9_-]+$/.test(tag)) process.exit(1);
    const hash = require("crypto").createHash("sha256")
      .update(fs.readFileSync("drizzle/" + tag + ".sql")).digest("hex");
    console.log([entries.length, when, hash].join("|"));
  ')" || return 1
  actual="$(of_psql -X -w -d "$OF_PG_DB" -qAt -c "
    BEGIN READ ONLY;
    SET LOCAL statement_timeout = '5s';
    SELECT count(*) OVER (), created_at, hash,
           EXISTS (SELECT 1 FROM ozon_sync_jobs WHERE status IN ('pending','running'))
    FROM drizzle.__drizzle_migrations ORDER BY created_at DESC, id DESC LIMIT 1;
    COMMIT;")" || return 1
  case "$actual" in
    "$expected|t") warn "Ozon sync pending or running" ;;
    "$expected|f") ;;
    *) return 1 ;;
  esac
  ok "migrations ${expected%%|*}, latest timestamp and SHA-256 match"
}

check_service() {
  local name="$1" kind="$2" state
  # Read only the outer launchd job. Resource coalitions can also say state = active.
  state="$(launchctl print "$(of_launchd_domain)/$OF_LABEL_PREFIX.$name" |
    awk -F " = " -v kind="$kind" '
      /^[[:space:]]+state = / && !s {s=$2}
      /^[[:space:]]+last exit code = / {e=$2}
      END {
        if (kind=="active" && s=="running") print "running";
        else if (kind=="timer" && e ~ /^0$/ && s ~ /^(not running|waiting|running)$/) print s;
        else exit 1
      }')" || return 1
  if [ "$kind" = timer ]; then
    ok "$name loaded, last exit 0"
    [ "$state" != running ] || warn "$name timer running"
  else
    ok "$name running"
  fi
}

# A successful hourly no-op does not mean yesterday's scheduled sync succeeded.
check_sync_date() {
  local due stamp day attempts
  due="$(node -e '
    // The due time is 05:45 Moscow (02:45 UTC).
    console.log(new Date(Date.now() - 165 * 60000).toISOString().slice(0, 10))
  ')" || { warn "Ozon daily sync date unavailable"; return; }
  if [ -f "$OF_STATE_DIR/ozon-sync.last" ] && IFS= read -r stamp < "$OF_STATE_DIR/ozon-sync.last" &&
     [ "$stamp" = "$due" ]; then
    ok "Ozon daily sync complete for last due day"
  else
    warn "Ozon daily sync not confirmed for last due day"
    if [ -f "$OF_STATE_DIR/ozon-sync.attempts" ] &&
       read -r day attempts < "$OF_STATE_DIR/ozon-sync.attempts" && [ "$day" = "$due" ]; then
      case "$attempts" in
        1|2|3) warn "Ozon unsuccessful scheduled attempts $attempts of 3" ;;
        *) warn "Ozon attempt count invalid" ;;
      esac
    fi
  fi
}

check_container() {
  local running
  running="$(docker inspect -f '{{.State.Running}}' "$1")" || return 1
  [ "$running" = true ]
}

https_code() {
  curl -q --noproxy '*' --cacert "$OF_STATE_DIR/of-server-root-ca.crt" \
    --max-time 10 -sS -o /dev/null -w "$1" "https://localhost$2"
}

check_link() {
  local encoded="${1//\//%2F}" redirect code login
  login="/login?next=%2Fapp%2Fmarketplaces%2F$encoded"
  # Never follow a returned Location. Request only the known same-origin login URL.
  redirect="$(https_code '%{http_code} %{redirect_url}' "/app/marketplaces/$1")" || return 1
  [ "$redirect" = "307 https://localhost$login" ] || return 1
  code="$(https_code '%{http_code}' "$login")" || return 1
  [ "$code" = 200 ] || return 1
  ok "HTTPS $1 redirect and login"
}

check_storage() {
  local kb spool
  kb="$(du -sk "$OF_LOG_DIR" | awk '{print $1}')" || kb=""
  case "$kb" in
    ''|*[!0-9]*) warn "cannot measure logs" ;;
    *) [ "$kb" -le 1258291 ] || warn "logs exceed 1.2 GiB" ;;
  esac
  node -e '
    const fs = require("fs"), dir = process.argv[1];
    if (fs.lstatSync(dir).isSymbolicLink()) process.exit(1);
    let count = 0, recent = false;
    for (const name of fs.readdirSync(dir)) {
      if (!/^of-backup-\d{8}-\d{6}\.tar(?:\.gpg)?$/.test(name)) continue;
      const file = fs.lstatSync(require("path").join(dir, name));
      if (!file.isFile() || !file.size) continue;
      count++;
      const age = Date.now() - file.mtimeMs;
      if (age >= 0 && age <= 36 * 3600000) recent = true;
    }
    console.log("INFO completed backups " + count);
    if (count > 14) console.log("WARN backups exceed normal retention of 14");
    if (!recent) console.log("WARN no completed backup in 36 hours");
  ' "$OF_BACKUP_DIR" || warn "cannot verify recent backup"
  # Stat private temporary files only. Never open a ZIP or read its owner metadata.
  node -e '
    const fs = require("fs"), path = require("path"), dir=process.argv[1];
    if (!fs.existsSync(dir)) process.exit(0);
    const st=fs.lstatSync(dir);
    if (!st.isDirectory() || (process.platform!=="win32" && (st.mode & 63))) process.exit(1);
    let bytes=0, stale=false, parts=0;
    for (const name of fs.readdirSync(dir)) {
      if (!/^ozon-[0-9a-f-]{36}\.(zip|part|tmp|json)$/.test(name)) continue;
      const file=fs.lstatSync(path.join(dir,name));
      if (!file.isFile()) continue;
      bytes+=file.size;
      stale ||= Date.now()-file.mtimeMs>25*3600000;
      if (name.endsWith(".part")) parts++;
    }
    if (bytes>21*1024**3) console.log("WARN export cache exceeds 21 GiB");
    if (stale) console.log("WARN export cache contains expired files");
    if (parts) console.log("WARN export in progress or incomplete");
  ' "$HOME/.openfinance-ozon-exports" || warn "cannot verify private export cache"
  # Durable product-only versions have no TTL. Inspect pairs and permissions without reading their contents.
  node -e '
    const fs=require("fs"), path=require("path"), dir=process.argv[1];
    if (!fs.existsSync(dir)) process.exit(0);
    const check=s=>process.platform==="win32" || (s.uid===process.getuid() && !(s.mode & 63));
    const st=fs.lstatSync(dir);
    if (!st.isDirectory() || !check(st)) process.exit(1);
    const pairs=new Map(), scopes=new Map();
    let bytes=0, count=0, partial=false;
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{64}-[0-9a-f-]{36}\.(zip|json|json\.part)$/.test(name)) continue;
      const entry=fs.lstatSync(path.join(dir,name));
      if (!entry.isFile() || !check(entry)) process.exit(1);
      if (name.endsWith(".part")) { partial=true; continue; }
      const [id,ext]=name.split("."), key=id.slice(0,64);
      pairs.set(id,(pairs.get(id)||0)+1);
      if (ext==="zip") {
        count++; bytes+=entry.size;
        scopes.set(key,(scopes.get(key)||0)+1);
      }
    }
    console.log("INFO product versions "+count+", MiB "+Math.ceil(bytes/1024**2));
    if (partial || [...pairs.values()].some(n=>n!==2)) console.log("WARN incomplete product archive pair");
    if (bytes>48*1024**3 || count>512 || [...scopes.values()].some(n=>n>180)) console.log("WARN product history exceeds configured limits");
    else if (bytes>43*1024**3 || count>=460 || [...scopes.values()].some(n=>n>=162)) console.log("WARN product history near capacity");
  ' "$HOME/.openfinance-ozon-history" || warn "cannot verify private product history"
  if [ -e "$OF_STATE_DIR/deploy.lock" ] || [ -L "$OF_STATE_DIR/deploy.lock" ]; then
    warn "deploy lock present"
  fi
  # Optional on the Mac. Never read the spool payload.
  if pgrep -x xray >/dev/null; then
    spool="${XRAY_SPOOL_PATH:-$(of_env_get XRAY_SPOOL_PATH)}"
    if [ -n "$spool" ]; then
      if [ ! -d "${spool%/*}" ] || [ ! -w "${spool%/*}" ] || [ -L "$spool" ]; then
        warn "Xray spool unavailable"
      elif [ "$spool" -nt "${spool%/*}/status.json" ]; then
        warn "Xray spool awaiting acknowledgement"
      fi
    fi
  fi
}

main() {
  [ "$#" -eq 0 ] || { fail "status takes no arguments"; return 1; }
  cd "$OF_APP_DIR" || { fail "missing checkout"; return 1; }
  local name
  check_health || fail "health, version or database"
  check_journal || fail "migration count, latest timestamp/hash or database query"
  for name in app awake; do check_service "$name" active || fail "$name inactive"; done
  if [ -f "$(of_launchd_plist site-stock)" ]; then
    check_service site-stock timer || fail "site-stock unloaded or last exit not zero"
  fi
  for name in ozon-sync backup; do check_service "$name" timer || fail "$name unloaded or last exit not zero"; done
  check_sync_date
  if [ "$(of_db_mode)" = brew ]; then
    check_service postgres active || fail "postgres inactive"
  else
    check_container "$OF_PG_CONTAINER" || fail "postgres inactive"
  fi
  check_container "$OF_CADDY_CONTAINER" || fail "caddy inactive"
  for name in ozon transfer transfer/export; do check_link "$name" || fail "HTTPS $name redirect or login"; done
  check_storage
  return "$failed"
}

# docker exec -i must never consume the shell program when run over stdin.
main "$@" </dev/null 2>/dev/null
