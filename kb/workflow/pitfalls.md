---
id: pitfalls
title: Pitfalls before handover
read_when: Checking recurrent failures before release
owns: []
sources: ["LEARNING_LOG.md",".cursor/rules/security.mdc",".cursor/rules/drizzle.mdc"]
tags: ["risks","lessons","грабли"]
updated: 2026-12-20
---
<!-- // PURPOSE: Pitfalls before handover. -->
# Pitfalls before handover

| Incident | Ask | Rule |
| --- | --- | --- |
| Transfer store synced | All callers? | Guard timer, manual, forced stages and selectors. |
| Truncated windows | Full last page? | Require an end signal, detect cursor loops, reconcile totals, stage first. |
| Lost WB reply | Committed? | Reserve, read back before retry, test a second tab. |
| Mixed permit dates | One fact? | Keep manual permits whole, recheck marking. |
| Unit vs line | Which unit? | Trace kopecks, qty and returns from source through KPI and graph. |
| Stale smoke test | Baseline? | Compare failure IDs. Inherit global precision. Empty custom dates follow the page. |
| Live wildcard test | Data fallback? | Use offline list, --unit for cluster and calculator. |
| HTTPS login host | Redirect owner? | Limit query, headers, hashes, ports and next. Check signed-out LAN redirect. |
| Global throttle | One actor blocks others? | Scope limits, bound workers and queue, test expiry. |
| CPU and disk | Refresh or error growth? | Bound work, logs, spool, scans, caches, backups and files. Alert above caps. |
| Stale service config | Live file? | Diff, back up, validate, apply, check jobs and client. |
| Windows or mDNS | Encoding, path, trust? | UTF-8 LF shell, verified host alias per release. |
| Concurrent trees | Other owners? | Isolate commits, check worktrees, deploy and sync. |
| pg_restore stops at TOC | Full decode? | Check hashes, decode without DB. Drain after --list to avoid tar SIGPIPE. |
| FBO batch drift | Full retry? | Pace pages, retry transient once, compare successful scan and warnings. |
| Bad ZIP | Complete? | Verify CRC, JSON index, media, links, permissions, expiry. Keep drafts free of private metadata. |
| Edge Node imports | Removable? | Gate node:fs with positive NEXT_RUNTIME nodejs. Build. |
| Next bundles | Missing ZIP 404 after restart? | Share timers only, local error types, test two loads and interruption. |
| Review conflicts | Safe draft? | Hide seller-only and disputed records, require clear reply approval, test file order. |
| Mirror duplicates | Same bytes? | Deduplicate within each privacy boundary, retain URLs, test shared photos. |
| Card missed | Owner wording? | Test phrases, paths and keywords. |
| Stale plans | Real route? | Check status, hooks and UI at all breakpoints. |
| Refund drift | Delivery reversed? | Separate cancellations and returns across dates and at zero cash. |
| Empty KPI | Store, dates, coverage? | Preserve explicit dates, reject bad defaults and order prices. Test page and block reset at 375/768/1400. |
| Stale digest | Rows unchanged? | Verify content and amounts under revision lock. Preserve old rows and mark refresh failure. |
| Ad drift | Adjustment without SKU? | Reconcile daily, verify correction, show residuals. Never double charge. |
| Sync race | Write owner? | Lock tenant/shop, renew heartbeat, check in transaction, cap retries. |
| Delayed Ozon retry | Which clock wrote the row? | Set both initial timestamps in UTC and check updated_at for stale jobs. |
| DRR ×100 | Ratio or cash? | Kopecks for cash, preserve unknowns, compare UI, server, sheets and exports. |
| Wide SKU | Status anchor? | Position scrollport, test all columns with keyboard and mobile. |
| Divergent files | Correct export? | Bind UUID, cap decoded bytes, retry cached conflicts once. |
| Missed daily job | Real success? | Check the due stamp, attempts and deploy gate. Bound retries by deadline. |
| Article conflict | Same account? | Check scope on insert and update. Reject blank filters, hide API and SQL payloads. |
| Cross-page formulas | Source period? | Keep page and block scope. Reject missing inputs, clip exports to visible cells. |
