---
id: block
title: Add or change a BlockGrid tile
read_when: Editing a tile, source field, grid or dashboard template
owns: []
sources: ["src/lib/blocks/registry.ts","src/lib/blocks/default-layouts.ts","src/app/api/blocks/sources/route.ts","src/app/api/blocks/relations/route.ts","src/lib/ai/prompts/block-skills/index.ts",".cursor/rules/blocks.mdc","docs/PAGE_PERIODS.md"]
updated: 2026-12-20
---
<!-- // PURPOSE: Keep the grid, exported values, relations, settings and AI context in sync. -->

# BlockGrid tile

1. Read [block rules](../../.cursor/rules/blocks.mdc) and [new block skill](../../.claude/skills/of-new-block/SKILL.md). Use an existing metric for dashboard summaries. A standalone section follows [page](page.md). Grep `unit.ozon-kpi` and `stock.expiry` to see publishing and relation hooks.
2. Add a client `BlockDef` under `src/lib/blocks/catalog/` with stable type, pages, category, default and minimum size, Russian labels and empty-state action. Add `ALL_BLOCKS` and `BLOCK_META` in `registry.ts`. Check `icon-library.ts` and `icon-resolver.ts` for new icons. Send string `iconName` across RSC. Keep definitions and `sanitizeBlocks` client-side.
3. Parse config with Zod and memoize by `instance.config`. Save persistent choices via `onConfigChange`. Call hooks above loading, error and density returns, including `useBlockValuePublisher`. Use `DndContext` with a stable `useId()`. Use settings primitives including `DropdownSelect` from [settings controls](../../src/components/blocks/settings/README.md).
4. For bindable tiles start with `sourceBinding: 'empty'`. Keep publisher keys, units and `fieldsForBlock` identical. Publish money in kopecks with `__money`, readable `__labels`, [period](../../docs/PAGE_PERIODS.md) via `useBlockPeriod` and `__periodKey`, and scoped `__aiContext`.
5. Check both `src/app/api/blocks/sources/route.ts` and `relations/route.ts` for `TYPE_LABELS`, `PAGE_LABELS` and `DEFAULT_PAGE_KEYS`. Sources also owns `CATEGORY_ORDER` and `fieldsForBlock`. For new grid pages verify `src/lib/blocks/default-layouts.ts`, workspace templates and `use-cross-page-relations.ts` plus `src/components/blocks/cross-page-pin.tsx`. Scope layouts by workspace and page key. Boards and nav use the default workspace.
6. Check `src/components/blocks/` for `MAP_PREVIEWS` in `map-previews/index.tsx`, responsive sizes in `block-grid.tsx` and `SKILL_HINTS` in `block-settings-dialog.tsx`. Add the prompt and both `BLOCK_SKILLS` and `BLOCK_TYPE_META` in `src/lib/ai/prompts/block-skills/index.ts`. Review [AI permissions](ai.md) before expanding `AI_MUTABLE_BLOCK_TYPES` in `block-grid.tsx`.
7. Add a pure regression. Run `python -X utf8 tools/run_tests.py blockgrid-responsive` and repeat for `block-import-export`, `source-binding`, `source-context`, `workspace-templates` and `prompt-resolver` as applicable. Verify add, resize, configure, reload, cross-page binding and mobile overflow in an isolated test workspace.

Follow [testing](../workflow/testing.md), [UI](../workflow/ui.md) and [pitfalls](../workflow/pitfalls.md) before [release](release.md).
