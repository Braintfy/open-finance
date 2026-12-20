---
name: of-memory
version: 1.0.0
description: |
  Locate existing project knowledge and route new lessons, release history or owner preferences.
  TRIGGER when: user says «запиши граблю», «сохрани в память», «когда/почему мы перешли с X на Y», «найди в памяти», or you discovered a new gotcha worth persisting.
  DO NOT TRIGGER when: starting a task (use AGENTS.md and kb/INDEX.md) or closing a stage (use of-end-session).
allowed-tools:
  - Read
  - Edit
  - Grep
  - Bash
---

# Locate and record knowledge

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and
[knowledge maintenance](../../../kb/workflow/harness.md).

- For current behavior use `python -X utf8 tools/kb.py where transfer` with the relevant path or word, the matching
  card and live code. Check [document status](../../../kb/docs.md) before relying on old plans.
- For a historical decision, inspect the relevant release receipt, changelog entry and
  scoped history. Distinguish a recorded decision from an inference.
- Keep project facts, paths and procedures in the owning card or runbook. Edit the original
  domain rule and link to it. For a repeatable bug add a regression, a question and rule in
  [pitfalls](../../../kb/workflow/pitfalls.md), and append the lesson to `LEARNING_LOG.md`.
  Use [finish](../../../kb/workflow/finish.md) for a release.
- Personal memory outside Git is for owner preferences, corrections and decisions only.
  If authorized, update the existing dated note or add one with the reason, how to apply it
  and a pointer to the project card. Keep the index brief. Never store account data or secrets.

Verify changed links and run `python -X utf8 tools/kb.py check` after knowledge changes.
