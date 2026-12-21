---
id: release
title: Mac health and production release
read_when: Check Mac health, release the hub or recover a release
owns: []
sources: ["deploy/macos/status.sh", "docs/DEPLOY_MAC.md"]
updated: 2026-12-21
---

<!-- // PURPOSE: Check and release the private Mac hub without disturbing other sessions. -->

# Mac release

## Read-only checks

1. Use the existing SSH alias and the known host key. See [Mac passport](../../docs/DEPLOY_MAC.md) §§2–3. If Windows mDNS fails, set MAC_LAN to the verified current address in the passport and use the fallback below. Stop on an unknown or changed key. Keep host verification enabled.

   ```bash
   ssh -o StrictHostKeyChecking=yes of-server 'cd ~/srv/open-finance && bash deploy/macos/status.sh'
   ssh -o StrictHostKeyChecking=yes -o HostName="${MAC_LAN:?verify LAN address}" -o HostKeyAlias=of-server.local of-server 'cd ~/srv/open-finance && bash deploy/macos/status.sh'
   ```

   If the checkout predates this tool, inspect the local helper first. From Git Bash at the repository root, stream it over SSH without copying a file to the Mac.

   ```bash
   ssh -o StrictHostKeyChecking=yes of-server 'cd ~/srv/open-finance && bash -s' < deploy/macos/status.sh
   ```

2. Require exit 0. The tool compares health version with the first release in `CHANGELOG.md`, checks DB health, migration count and latest timestamp/SHA-256, app, awake, Postgres, Caddy, both timers and their last exits. It expects same-origin 307 redirects retaining each Ozon and transfer path and 200 login pages. This covers anonymous access only. The journal check covers the tip, so historical SQL edits still require review.
3. Read every WARN. A zero timer exit can be a no-op. Check the last due Ozon stamp and the retry count. The deploy script checks the timer and jobs before pull and again before stopping the app. Wait for the deploy lock, pending or running sync and active timers to clear. Recheck just before release. The server checks current jobs but a new timer can start later. Avoid the 04:15 backup and 05:45 Ozon windows (Moscow time) and hourly catch-up runs. Investigate logs above 1.2 GiB (normal cap 1 GiB or 14 days), enabled Xray spool warnings, backups older than 36 hours or over retention. Never delete a lock or run `install.sh` as a probe.
4. For a health request stop here. Return only safe metadata and failures. Never paste environment files, archives, DB rows, raw logs, service dumps or credentials.

## Before a release

1. Confirm the authorized release scope, branch, reviewed commit and maintenance window with the coordinating session. Check other worktrees and open work for overlap. Follow [testing](../workflow/testing.md) in isolation. Include `python -B tools/test_mac_status.py` for changes to the probe. Confirm the release header, clean diff and secret review. Keep the Windows development snapshot separate.
2. Read the Mac branch, upstream, commit, clean state and available space. Require a clean checkout, enough room for dependencies, a full build and a backup, and the approved branch tracking its matching origin branch (normally `main` → `origin/main`).

   ```bash
   ssh of-server 'cd ~/srv/open-finance && git branch --show-current && git rev-parse --abbrev-ref "@{upstream}" && git rev-parse HEAD && changes="$(git --no-optional-locks status --porcelain)" && test -z "$changes" && df -h .'
   ```

3. Fetch origin locally. Review every change from the deployed commit to the approved tip, including `drizzle/`, Compose, Caddy, launchd and deployment scripts. Verify ancestry with `git merge-base --is-ancestor`. Integrate and push only the approved branch by fast-forward. Recheck the remote tip against the reviewed SHA immediately before deployment. Stop on divergence, drift, dirty files or unreviewed changes. Never force, reset, overwrite the server checkout or bundle another session's work.
4. Verify a completed host backup. Separately check whether the optional independent copy exists per passport §6. If absent, report the single-host risk. Never move secrets to an unapproved destination. Check manifest hashes, `pg_restore --list` and a decode to `--file=/dev/null` privately on the host. Timestamp and size alone cannot prove restorability. Before Compose changes, record volume identity, CA, aggregate row counts and log limits for comparison per §4. Standard retention is 14 archives. If an extra approved backup would rotate older archives, count all completed backups first and use a one-command `KEEP` large enough to preserve them. Protect snapshots during the release. Do not trigger extra rotation or delete backups. An override applies only to that command. Check the configured scheduled retention separately.

For a local unencrypted snapshot use a private host shell with `deploy/macos/lib.sh` loaded.
Set `bundle` to the verified absolute archive path. After the four payload hash comparisons,
drain the pipe after a successful table-of-contents read. Never restore into a live DB for a check.

```bash
set -euo pipefail
tar -xOf "$bundle" db.dump | { of_pg_restore --list >/dev/null && cat >/dev/null; }
tar -xOf "$bundle" db.dump | { of_pg_restore --file=/dev/null && cat >/dev/null; }
```

## Deploy and verify

- Before restarting, check for active ZIP builds (`.part` files in `~/.openfinance-ozon-exports`).
  Temporary ZIPs expire after 24 h. Inspect private product version capacity and incomplete pairs via status.sh. Durable product ZIPs in `~/.openfinance-ozon-history` have no TTL and are outside the DB backup. Check cache size and stale files when present. The timer resumes on startup.
- Run the standard command only for an authorized release. It pulls fast-forward only, stops the app while building and checks health after restart. Do not use `--during-sync` or bypass a lock.

  ```bash
  ssh of-server 'cd ~/srv/open-finance && bash deploy/macos/deploy.sh'
  ```

- Exit 3 signals pending migrations before pull. Stop and get explicit owner consent for the specific Mac migration set. Follow [database checks](db.md), confirm the release tip again, then run `ssh of-server 'cd ~/srv/open-finance && bash deploy/macos/deploy.sh --migrate'`. The script takes a pre-migration backup, applies migrations and restores vector indexes. Never run `db:push`. Verify the new backup as above.
- Repeat the read-only checks and confirm Mac HEAD equals the reviewed SHA. Verify changed services and volume metadata. Check HTTPS login, Ozon analytics and the transfer page from the client. Use read-only views. Do not send seller data, create products or change stock for a smoke test.
- Report the commit range, app version, migration outcome, backup verification, status, browser checks and unresolved warnings. Record the release receipt in the project workflow.

## Optional inventory reader

Use [Restoremind stock](../../docs/RESTOREMIND_STOCK.md) for the operator pin, sender isolation, bootstrap, checks and revocation. The regular deploy does not install an extra LaunchAgent. After an approved first activation, verify the first and a later scheduled fetch, pause safety, a fresh projection and a clean site-stock exit.

## Recovery

A failed build may leave the app stopped and the previous build overwritten. Stop competing releases, preserve backups and diagnose privately. Prefer a reviewed forward fix. Without schema changes, a reviewed revert on the approved branch can go through the same fast-forward process. After migrations, confirm compatibility first. A restore may discard newer writes. Require explicit owner approval for data loss, preserve the current database first, then use passport §6 with matching code and secrets. Re-run the full checks.
