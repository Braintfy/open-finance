---
id: finish
title: Review and finish a stage
read_when: Review, commit, push and hand over
owns: []
sources: ["CHANGELOG.md","LEARNING_LOG.md",".claude/skills/of-end-session/SKILL.md"]
tags: ["handover","git","report","commit","push","сдать"]
updated: 2026-12-20
---
<!-- // PURPOSE: Review and finish a stage. -->
# Review and finish a stage

1. Read [pitfalls](pitfalls.md). Compare the result with the owner's literal request. Run
   [testing](testing.md), verify actual UI/CLI behavior and independently review large changes.
2. Keep knowledge in the repo. Update the affected card, test registry, doc status and runbook.
   Pair a repeatable bug with a regression test and one pitfall. Append new lessons to LEARNING_LOG.
   For releases update the first `## [X.Y.Z] - YYYY-MM-DD` heading in CHANGELOG.md.
   Record verification and rollback in kb/receipts. See [maintenance](harness.md).
3. Check `git status --short --branch`, `git worktree list`, upstream and staged paths.
   Stage explicit reviewed paths. Run `git diff --cached --check` and `python -B -X utf8 tools/check_staged.py`.
   Also review the full staged diff privately. The checker can miss real credentials.
   Keep env, local notes, credentials, seller exports, fixtures with real data and dumps out of Git.
4. Only the lead commits and pushes verified stages to the intended branch.
   Never use force. A parallel feature remains separate until approved for integration.
   A production rollout requires the [Mac runbook](../runbooks/release.md).
5. Account for [disk](disk.md). Give the owner a short Russian report covering the result,
   active version, verification, links, cleanup, limitations and any real decision still needed.
