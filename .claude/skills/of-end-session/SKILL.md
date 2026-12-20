---
name: of-end-session
version: 1.0.0
description: |
  Complete Open Finance verification, knowledge updates, release notes and a reviewed lead-only handover.
  TRIGGER when: user says «заверши сессию», «оформи релиз», «handoff», «обнови память/чейнджлог», or significant work is done and needs documenting.
  DO NOT TRIGGER when: no code/doc changes happened this session, or mid-task.
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
---

# Finish a stage

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and
[finish](../../../kb/workflow/finish.md). Check the owner's literal request against the
actual result. Review [pitfalls](../../../kb/workflow/pitfalls.md) and verify the
[baseline and relevant gates](../../../kb/workflow/testing.md). Flag incomplete coverage.

- Update the affected cards and registries. Add regression evidence for a recurring failure.
  Follow [knowledge maintenance](../../../kb/workflow/harness.md) for status, receipts and
  generated indexes. Append lessons to `LEARNING_LOG.md` without editing existing entries.
- For a release, keep the first `## [X.Y.Z] - YYYY-MM-DD` heading in
  [CHANGELOG.md](../../../CHANGELOG.md) parseable by `next.config.mjs`.
  Use a minor increment for a feature and a patch for a fix. Explain the cause and correction.
  Include verification and rollback in the receipt. Run `python -X utf8 tools/kb.py check`.
- Only the lead stages reviewed paths, checks the staged diff for secrets and pushes a verified
  commit to the intended branch. Preserve other sessions. No force or automatic deployment.
  Follow the [Mac procedure](../../../kb/runbooks/release.md) for an authorized release.

Report in Russian within ten lines. Distinguish local, committed and deployed work.
Include the checked version, limitations, cleanup and any decision still needed.
