---
name: of-new-block
version: 1.0.0
description: |
  Add a BlockGrid dashboard tile over shared metrics and verify registration, settings, bindings and AI context.
  TRIGGER when: user asks for a new block, a new widget/card on a BlockGrid page, or a new feature that should be a block type.
  DO NOT TRIGGER when: editing an existing block (use of-blocks-dev and blocks.mdc) or creating a standalone page (use the page runbook).
allowed-tools:
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - Bash
---

# Add a dashboard tile

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md),
[the tile registration checklist](../../../kb/runbooks/block.md) and
[block rules](../../../.cursor/rules/blocks.mdc). A standalone section follows
[page routing](../../../kb/runbooks/page.md).

- Trace the new type through every registry in the checklist. Verify the empty state
  offers a useful action before binding a source.
- Bind a second tile to a published value. Check units, periods, relation labels and
  AI context on synthetic inputs. Change the active workspace and confirm isolation.
- Exercise loading, missing data and error states before and after resize. Change a setting,
  reload and confirm the selection persists. Verify mobile overflow, keyboard access and touch.

Follow [offline testing](../../../kb/workflow/testing.md), [browser verification](../../../kb/workflow/ui.md)
and [finish](../../../kb/workflow/finish.md). Preserve active build caches.
