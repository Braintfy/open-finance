---
id: pitfalls
title: Pitfalls before handover
read_when: Checking recurrent failures before release
owns: []
sources: ["LEARNING_LOG.md",".cursor/rules/security.mdc",".cursor/rules/drizzle.mdc"]
tags: ["risks","lessons","грабли"]
updated: 2026-12-21
---
<!-- // PURPOSE: Pitfalls before handover. -->
# Pitfalls before handover

| Incident | Ask | Rule |
| --- | --- | --- |
| Transfer shop synced | All callers? | Guard timers, UI and forced stages. |
| Truncation | Last page full? | Check end, loops and totals before replace. |
| Lost WB reply | Committed? | Reserve, read back, test another tab. |
| Permit dates | Same document? | Keep manual records whole, recheck marks. |
| Unit vs line | Scale? | Trace kopecks, units and refunds to KPI and graph. |
| Stale smoke | Baseline? | Diff failures, precision and gaps. |
| Live wildcard | Fallback? | Use offline list and --unit for cluster and calculator. |
| HTTPS login | Host? | Bound query, headers, hashes, ports and next. Test LAN redirect. |
| Throttling | One user? | Scope limits, test expiry. |
| CPU/disk | Growth? | Cap work and storage. Alert above caps. |
| Config drift | Live file? | Diff, back up, validate, deploy, test jobs and client. |
| Windows | Path or trust? | UTF-8 LF scripts, verified SSH alias. |
| Worktrees | Other owners? | Isolate commits, check jobs and deployments. |
| pg_restore | Full decode? | Verify hashes, drain --list, decode without DB. |
| FBO drift | Full retry? | Pace reads, retry transient once. Compare scan and warnings. |
| ZIP | Complete? | Check CRC, scope, expiry and durable versions. |
| Edge | Node imports? | Gate fs by NEXT_RUNTIME nodejs. Build. |
| Missing export | Restart? | Share timers only. Test abort and retry. |
| Reviews | Safe draft? | Hide disputes and PII. Check consent and order. |
| Mirror | Same bytes? | Deduplicate in scope, retain URLs, test shared photos. |
| Missed card | Wording? | Test phrases, paths and keywords. |
| Stale plan | Live route? | Check status, hooks and all widths. |
| Refund | Reversal? | Separate cancellations across dates, even at zero cash. |
| Empty KPI | Shop and dates? | Keep dates, reject order prices, test resets at 3 widths. |
| Digest | Same rows? | Lock revision. Check rows and sums. Keep old on error. |
| Ads | No SKU? | Check daily corrections and residuals. Charge once. |
| Sync race | Owner? | Lock shop, renew heartbeat, cap retries. |
| Ozon retry | Clock? | Set both times in UTC, check updated_at. |
| DRR ×100 | Ratio or cash? | Keep nulls, compare UI, server, sheets and exports. |
| Wide SKU | Anchor? | Position scrollport. Test all columns on mobile and keyboard. |
| Wrong file | Export? | Bind UUID, cap bytes, retry cached conflict once. |
| Daily job | Success? | Check date, attempts, deadline and deploy gate. |
| Article | Account? | Scope writes. Reject blank filters. Mask errors. |
| Formulas | Period? | Keep page and block scope, nulls and visible export cells. |
| Double FBS | Shelf? | Exclude mirror. Start each component once. |
| Receipt | Still present? | Cover sale day, cap units, quarantine vanished evidence. |
| Wrong lot | Confirmed? | Recheck id, quantity and pool loss in transaction. |
| Kit | Sale date? | Keep dated zero and recipe. Compare gross only. |
| Backfill | Counted? | Protect zero deltas too. Reserve until actual receipt. |
| Old margin | Store and SKU? | Protect manual costs, clear stale prices on rebind. |
| Layout | Custom? | Keep geometry, refresh pinned names, test mobile. |
| Cursor | Equal dates? | Type dates, scope categories, test over 100 rows. |
| Inbox | Kopecks? | Confirm RUB, positive amount and separate sign. |
| No sales | Receipt today? | Refresh physical returns after verified empty days too. |
| CSV | Quoted LF? | Split records first. Reject multiline money. |
| Failed report | Slot free? | Exclude failed UUIDs. |
| Key | Same shop? | Check issuer, scope and revision. |
| Duplicate note | Date switch? | Unique sibling keys. |
