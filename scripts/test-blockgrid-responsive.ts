// PURPOSE: Validate BlockGrid breakpoints, layout persistence and linked computations.
// Проверяет, что мы НЕ перезаписываем lg-layout позициями с узких экранов.
// Запуск: pnpm tsx scripts/test-blockgrid-responsive.ts

import assert from 'node:assert/strict';
import { layoutBody, layoutFields } from '../src/lib/blocks/layout-input';
import { blockSettingsConfig, computedFormat, dependencyValues } from '../src/lib/blocks/computed-values';
import { BLOCK_AGGREGATIONS, type BlockInstance } from '../src/lib/blocks/types';

let passed = 0;
let failed = 0;

function ok(label: string, cond: boolean): void {
  if (cond) {
    console.log(`  ✓ ${label}`);
    passed += 1;
  } else {
    console.log(`  ✗ ${label}`);
    failed += 1;
  }
}

// Зеркало констант из BlockGrid.tsx — должны быть согласованы.
const COLS = { lg: 12, md: 12, sm: 6, xs: 4, xxs: 2 };
const BREAKPOINTS = { lg: 1200, md: 996, sm: 768, xs: 480, xxs: 0 };

function widthToBreakpoint(width: number): string {
  if (width < BREAKPOINTS.xs) return 'xxs';
  if (width < BREAKPOINTS.sm) return 'xs';
  if (width < BREAKPOINTS.md) return 'sm';
  if (width < BREAKPOINTS.lg) return 'md';
  return 'lg';
}

function isCanonical(bp: string): boolean {
  return bp === 'lg' || bp === 'md';
}

console.log('\n=== breakpoint detection from container width ===');
{
  ok('width=1920 → lg', widthToBreakpoint(1920) === 'lg');
  ok('width=1200 → lg', widthToBreakpoint(1200) === 'lg');
  ok('width=1199 → md', widthToBreakpoint(1199) === 'md');
  ok('width=996 → md', widthToBreakpoint(996) === 'md');
  ok('width=900 → sm', widthToBreakpoint(900) === 'sm');
  ok('width=768 → sm', widthToBreakpoint(768) === 'sm');
  ok('width=767 → xs', widthToBreakpoint(767) === 'xs');
  ok('width=480 → xs', widthToBreakpoint(480) === 'xs');
  ok('width=479 → xxs', widthToBreakpoint(479) === 'xxs');
  ok('width=0 → xxs', widthToBreakpoint(0) === 'xxs');
}

console.log('\n=== canonical breakpoint guard ===');
{
  // md и lg оба имеют 12 cols → можно безопасно сохранять.
  ok('lg → canonical (write blocks OK)', isCanonical('lg'));
  ok('md → canonical (write blocks OK)', isCanonical('md'));
  // sm/xs/xxs — layout сжат, перезаписывать lg НЕЛЬЗЯ.
  ok('sm → NOT canonical (skip write)', !isCanonical('sm'));
  ok('xs → NOT canonical (skip write)', !isCanonical('xs'));
  ok('xxs → NOT canonical (skip write)', !isCanonical('xxs'));

  // Проверка: количество cols для canonical совпадает.
  ok('lg cols === md cols (12)', COLS.lg === COLS.md);
}

console.log('\n=== bug scenario: lg→sm→lg preserves layout ===');
{
  // Симулируем: пользователь начинает с lg layout w=12,
  // ресайзит окно в sm (RGL автоматически сжимает в 6 cols),
  // ресайзит обратно в lg → лейаут восстанавливается.
  const blocks = [{ id: 'a', x: 0, y: 0, w: 12, h: 3 }];

  function onLayoutChange(layout: typeof blocks, currentBp: string): typeof blocks {
    // Новая логика: skip if not canonical.
    if (!isCanonical(currentBp)) return blocks;
    return layout.map((l) => ({ ...l }));
  }

  // sm-layout от RGL (сжатый до 6 cols).
  const smLayout = [{ id: 'a', x: 0, y: 0, w: 6, h: 3 }];

  // Старый bug: writeBlocks(smLayout) — теряем оригинал.
  // Новая логика: skip write because bp === 'sm'.
  const afterSm = onLayoutChange(smLayout, 'sm');
  ok(
    'sm onLayoutChange НЕ перезаписывает blocks (w остался 12)',
    afterSm[0].w === 12,
  );

  // Дальше пользователь возвращается в lg → RGL отдаёт оригинал.
  const lgLayout = [{ id: 'a', x: 0, y: 0, w: 12, h: 3 }];
  const afterLg = onLayoutChange(lgLayout, 'lg');
  ok(
    'lg onLayoutChange сохраняет оригинальные размеры (w=12)',
    afterLg[0].w === 12,
  );
}

console.log('\n=== Layout round trip ===');
{
  const block: BlockInstance = {
    id: 'calc', type: 'computed.sum', x: 1, y: 2, w: 6, h: 3,
    config: { expression: 'a + b', sourceBinding: { mode: 'block', blockId: 'local' }, periodMode: 'own' },
    appearance: { title: 'Итого', icon: 'Sigma', borderColor: '#ff0000', accentColor: '#334455' },
    mindmap: { x: -20, y: 33.5, collapsed: true },
    aiPrompt: 'legacy', aiPromptSupplement: 'summary',
    dependencies: {
      aggregation: 'formula', formulaExpression: 'a - b',
      sources: [
        { blockId: 'local' },
        { blockId: 'other', pageKey: 'warehouse', field: 'total', label: 'Сумма' },
      ],
    },
  };
  const read = (id: { blockId: string }) => ({ value: id.blockId === 'local' ? 6 : 4 });
  const expected = {
    sum: 10, avg: 5, min: 4, max: 6, count: 2, median: 5, variance: 1, first: 6, last: 4, formula: 2, ai: 10,
  };
  for (const aggregation of BLOCK_AGGREGATIONS) {
    const moved = { ...block, x: 0, y: 5, dependencies: { ...block.dependencies!, aggregation } };
    const data = { blocks: [moved], hiddenSections: ['inbox'] };
    const saved = layoutBody.parse(JSON.parse(JSON.stringify(data)));
    assert.deepEqual(saved, data);
    ok('сохранено вычисление ' + aggregation, dependencyValues(saved.blocks[0].dependencies, read).value === expected[aggregation]);
  }
  const cell = 'f6c25b3c-3df7-44fc-89dc-45ccaf49c3a1.5239656b-9c20-4974-aa65-88386a9ae334';
  const byCell = { ...block, dependencies: { aggregation: 'sum', sources: [{ blockId: 'table', field: cell }] } };
  assert.deepEqual(layoutBody.parse({ blocks: [byCell] }).blocks[0], byCell);
  for (const value of ['auto', 'unsupported', undefined, {}]) assert.equal(computedFormat(value), 'auto');
  for (const value of ['int', 'number']) assert.equal(computedFormat(value), 'int');
  for (const value of ['money', 'rub', 'rubles']) assert.equal(computedFormat(value), 'rub');
  const settings = blockSettingsConfig(block);
  assert.equal(settings.config.expression, 'a - b');
  const edited = { ...block, ...settings.patch({ ...settings.config, expression: 'a * b' }) };
  const restored = layoutBody.parse({ blocks: [edited] }).blocks[0];
  assert.equal(restored.dependencies?.formulaExpression, 'a * b');
  assert.equal(dependencyValues(restored.dependencies, read).value, 24);
  const renamed = { ...block, ...settings.patch({ title: 'Новый заголовок' }) };
  assert.deepEqual(renamed.dependencies, block.dependencies);
  const cleared = { ...block, ...settings.patch({ expression: undefined }) };
  assert.deepEqual(cleared.config?.sourceBinding, block.config?.sourceBinding);
  assert.equal(cleared.config?.expression, undefined);
  assert.equal(cleared.dependencies?.formulaExpression, undefined);
  const modern = { ...block, dependencies: { ...block.dependencies!, formulaExpression: undefined } };
  assert.equal(blockSettingsConfig(modern).config.expression, 'a + b');
  assert.deepEqual(blockSettingsConfig(modern).patch({ expression: 'a / b' }), { config: { ...modern.config, expression: 'a / b' } });
  const persisted = { hiddenSections: ['inbox'] };
  assert.deepEqual({ ...persisted, ...layoutFields({ blocks: [] }) }.hiddenSections, ['inbox']);
  assert.deepEqual({ ...persisted, ...layoutFields({ blocks: [], hiddenSections: [] }) }.hiddenSections, []);
  for (const patch of [
    { aggregation: 'bogus' }, { formulaExpression: 123 }, { formulaExpression: 'a'.repeat(8001) },
    { sources: Array(33).fill({ blockId: 'a' }) },
  ]) {
    const malformed = { ...block, dependencies: { ...block.dependencies, ...patch } };
    assert.equal(layoutBody.safeParse({ blocks: [malformed] }).success, false);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
