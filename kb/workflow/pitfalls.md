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
| A scheduled job processed a transfer store | Which other caller can run? | Check timer, manual, forced stage and selector guards. |
| Daily windows were truncated | Does a full final page prove completion? | Require an end signal, detect repeated cursors, reconcile totals, stage before replacing. |
| Lost WB response | Was the write committed? | Reserve before sending, read back, never blindly retry. Check a second tab. |
| A template mixed document dates | Which fields form one fact? | Preserve manual permits as a unit and recheck marking. |
| Unit and line money confused | What is the unit? | Trace kopecks, quantity and returns through raw data, KPI and graph. |
| Stale smoke assertions | What did the baseline fail on? | Compare failure IDs. Money precision inherits the global setting. Empty custom dates use 30 Moscow days. |
| Live test hid in wildcard | Does a script fall back to data? | Use the explicit offline list. Require --unit for cluster and calculator. |
| HTTPS login lost its host | Who controls redirects? | Constrain query, headers, hashes, ports and next paths. Check signed-out LAN redirect. |
| Global throttle | Can one actor lock out others? | Scope limits, cap concurrency and queue length, test expiry. |
| Request and disk growth | What grows on refresh or error? | Bound CPU, logs, spool, scans, per-key caches, backups and files. Monitor beyond caps. |
| Stale service configuration | Is this file live? | Compare, back up, validate before applying. Check jobs and the real client afterward. |
| Windows scripts or mDNS fail | Encoding, path, trust? | UTF-8 and LF for shell, use the verified host alias fallback in release. |
| Concurrent checkouts | Who else owns this tree? | Isolate commits, inspect worktrees, active deployment and sync before publishing. |
| pg_restore stops at TOC | Did the whole backup decode? | Check hashes and full decode without a DB target. Drain the input after a successful --list so tar does not get SIGPIPE. |
| FBO requests differed by batch | Does retry restore the whole result? | Pace across pages, retry transient failures once, compare with a successful scan including existing warnings. |
| Incomplete ZIP | Are all parts and media present? | Check independent CRC, JSON index, references, file permissions and expiry. Keep private metadata out of site drafts. |
| Node imports in Edge build | Can webpack remove the import? | Keep node:fs inside a positive NEXT_RUNTIME nodejs branch. Run a real build. |
| Startup and route errors crossed Next bundles | Does a missing ZIP return 404 after restart? | Share only cache timers, keep error constructors local, test two module loads and an interrupted file. |
| Review exports disagree | Which versions can enter drafts? | Keep seller-only and conflicting records private. Require unambiguous reply approval. Test both file orders. |
| CDN mirrors doubled galleries | Are file bytes identical? | Deduplicate saved bytes within each privacy boundary, retain every URL and test locally shared photos. |
| Phrase missed the correct card | Does the owner's wording work? | Test actual multiword queries as well as file paths and single terms. |
| Old plans and manual registries | Does the UI route actually exist? | Use status index, grep live hooks, click through all breakpoints. |
