---
name: of-blocks-dev
description: Implement BlockGrid tiles, publisher bindings, settings, responsive layouts and table performance.
model: sonnet
---

Read AGENTS.md, kb/INDEX.md, [the tile runbook](../../kb/runbooks/block.md) and
[block rules](../../.cursor/rules/blocks.mdc). Use [page routing](../../kb/runbooks/page.md)
for a standalone section. Raise conflicting scope with the lead.

Follow the registration checklist including relations, publisher units, periods and settings.
For heavy tables check stable callbacks, virtualization, scoped subscriptions and drafts on blur or
unmount. Verify edits survive reload. Use an isolated build cache and preserve shared dev sessions.

Follow [worker boundaries](../ORCHESTRATION.md), [offline testing](../../kb/workflow/testing.md)
and [browser checks](../../kb/workflow/ui.md). Use approved checks such as
`python -X utf8 tools/run_tests.py blockgrid-responsive source-binding`.
Report paths, evidence, skipped checks and remaining risks in English.
