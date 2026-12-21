---
id: operations
title: Mac production and backups
read_when: Deploy, verify a release or recover
owns: ["deploy/inventory-read/**","tools/test_site_export.py","deploy/macos/**","src/app/api/health/**","scripts/sync-ozon-daily.ts","scripts/check-tenant-isolation.ts","tools/test_mac_status.py","tools/test_mac_sync.py"]
sources: ["docs/RESTOREMIND_STOCK.md","docs/DEPLOY_MAC.md","deploy/macos/status.sh","docs/LOCAL_RUN.md","deploy/macos/deploy.sh","deploy/macos/lib.sh","deploy/macos/of-backup.sh","deploy/macos/check-https.sh","src/app/api/health/route.ts"]
guides: ["release"]
tests: ["site-stock","ozon-sync-*","ozon-job","transfer-credentials"]
tags: ["deploy","production","mac","ssh","health","backup","release","hosting","сервер","мак","деплой","выпуск","бэкап","выкатить"]
updated: 2026-12-21
---
<!-- // PURPOSE: Mac production and backups. -->
# Mac production and backups

Production lives in the Mac clone on main. Use [release](../runbooks/release.md).
`install.sh` changes launchd and Compose. Use `status.sh` to inspect them.
The deployment lock protects against other deployments. Check the Ozon job and timer window
separately. LaunchAgent timers can be loaded and idle between runs.

Use the [database runbook](../runbooks/db.md) before approved schema work.
For large archives check the manifest and stream the dump to pg_restore with no database target.
The table-of-contents reader can exit early. Drain stdin when using pipefail or use full decoding
with `--file=/dev/null`. Do not copy archives containing secrets into a worktree.

The optional site-stock agent runs only for a pinned read-only inventory source.
Use the [inventory checklist](../../docs/RESTOREMIND_STOCK.md) for its dedicated SSH identity,
timer, control tests and rollback. The web application cannot start a remote command.
