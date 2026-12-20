// PURPOSE: Smoke-тест для resolvePromptStack — проверяет корректность сборки промпта по слоям.
// Запуск: pnpm tsx scripts/test-prompt-resolver.ts

import { createRequire } from 'node:module';
import type { NextRequest } from 'next/server';
import { resolvePromptStack } from '../src/lib/ai/prompt-resolver';
import {
  applyBlockReports,
  assembleSectionContext,
  buildExternalSourcesContext,
  type SectionBlockSnapshot,
} from '../src/lib/ai/section-insights';
import type { TenantSettings } from '../src/lib/db/schema/tenants';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`);
    failed++;
  }
}

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

function assertContains(text: string, substring: string) {
  if (!text.includes(substring)) {
    throw new Error(`Expected prompt to contain: "${substring.slice(0, 80)}..."\nGot: "${text.slice(0, 200)}..."`);
  }
}

function assertNotContains(text: string, substring: string) {
  if (text.includes(substring)) {
    throw new Error(`Expected prompt NOT to contain: "${substring.slice(0, 80)}"`);
  }
}

const baseSettings: TenantSettings = {};

console.log('\n=== resolvePromptStack smoke tests ===\n');

// 1. Default global prompt
test('1. Default global system prompt included', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'block',
  });
  assertContains(result.systemPrompt, 'Open Finance');
  assert(result.meta.layers.includes('global'), 'global layer missing');
});

// 2. Tenant override system prompt
test('2. Tenant override system prompt wins over default', () => {
  const settings: TenantSettings = { aiSystemPrompt: 'CUSTOM SYSTEM PROMPT FOR TEST' };
  const result = resolvePromptStack({
    tenantSettings: settings,
    scope: 'block',
  });
  assertContains(result.systemPrompt, 'CUSTOM SYSTEM PROMPT FOR TEST');
});

// 3. Block scope includes micro-agent layer
test('3. Block scope includes MICRO_AGENT_SYSTEM', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'block',
  });
  assertContains(result.systemPrompt, 'AI-микроагент Open Finance');
  assert(result.meta.layers.includes('micro-agent'), 'micro-agent layer missing');
});

// 4. Section scope — no micro-agent layer, but section context
test('4. Section scope has no micro-agent layer', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'section',
    pageKey: 'cashflow',
    sectionBlocks: [],
  });
  assertNotContains(result.systemPrompt, 'AI-микроагент Open Finance');
  assertContains(result.systemPrompt, 'Финансы');
  assert(!result.meta.layers.includes('micro-agent'), 'micro-agent should not be in section scope');
});

// 5. Section group prompt for cashflow
test('5. cashflow page → finance group prompt included', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'section',
    pageKey: 'cashflow',
  });
  // 'денежный поток' (lowercase) appears in SECTION_GROUP_DEFAULTS.finance
  assertContains(result.systemPrompt, 'денежный поток');
  assert(result.meta.layers.includes('section'), 'section layer missing');
});

// 6. Block skill for known type
test('6. Known block type gets skill prompt', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'block',
    blockType: 'unit.ozon-kpi',
    pageKey: 'marketplaces-ozon-dashboard',
  });
  assertContains(result.systemPrompt, 'ДРР');
  assertContains(result.systemPrompt, 'оплаты покупателей');
  assertContains(result.systemPrompt, 'проданные штуки');
  assertContains(result.systemPrompt, 'исторической себестоимости');
  assert(result.meta.layers.includes('block-skill'), 'block-skill layer missing');
});

// 7. User supplement wins over legacy aiPrompt
test('7. aiPromptSupplement wins over legacy aiPrompt', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'block',
    aiPromptSupplement: 'SUPPLEMENT TEXT',
    aiPromptLegacy: 'LEGACY TEXT',
  });
  assertContains(result.systemPrompt, 'SUPPLEMENT TEXT');
  assertNotContains(result.systemPrompt, 'LEGACY TEXT');
  assert(result.meta.layers.includes('supplement'), 'supplement layer missing');
  assert(!result.meta.layers.includes('legacy'), 'legacy should not appear when supplement is set');
});

// 8. Legacy fallback when supplement absent
test('8. Legacy aiPrompt used when supplement absent', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'block',
    aiPromptSupplement: undefined,
    aiPromptLegacy: 'LEGACY FALLBACK',
  });
  assertContains(result.systemPrompt, 'LEGACY FALLBACK');
  assert(result.meta.layers.includes('legacy'), 'legacy layer missing');
});

// 9. Pointwise scope includes pointwise prompt
test('9. Pointwise scope includes dependency analysis prompt', () => {
  const result = resolvePromptStack({
    tenantSettings: baseSettings,
    scope: 'pointwise',
    pageKey: 'cashflow',
  });
  assertContains(result.systemPrompt, 'граф зависимостей');
  assert(result.meta.layers.includes('pointwise'), 'pointwise layer missing');
});

// 10. Tenant override for group prompt
test('10. Tenant section group override replaces default', () => {
  const settings: TenantSettings = {
    aiPrompts: {
      sections: {
        groups: { finance: 'TENANT FINANCE OVERRIDE' },
      },
    },
  };
  const result = resolvePromptStack({
    tenantSettings: settings,
    scope: 'section',
    pageKey: 'cashflow',
  });
  assertContains(result.systemPrompt, 'TENANT FINANCE OVERRIDE');
  assertNotContains(result.systemPrompt, 'Денежный поток');
});

test('11. Stock page and stock block agree on FBS, returns and historical kit cost', () => {
  for (const scope of ['section', 'block'] as const) {
    const { systemPrompt } = resolvePromptStack({
      tenantSettings: baseSettings, scope, blockType: 'stock.quick-entry', pageKey: 'warehouse',
    });
    for (const rule of ['ReceivedBySeller', 'того же товара', 'сторно отмен доставки', 'первого проведённого',
      'Ozon FBO', 'Витрина FBS', 'по компонентам', 'Не делай выводов о прибыли']) assertContains(systemPrompt, rule);
    assertNotContains(systemPrompt, 'продажи Ozon движений не порождают');
  }
});

const stock: SectionBlockSnapshot = {
  blockId: 'ledger', type: 'stock.docs', title: 'Документы',
  output: { purchasesKopecks: 10305, salesCogsKopecks: null, arbitrary: 817263, supplier: 'PRIVATE' },
  config: { supplier: 'PRIVATE' }, aiContext: 'PRIVATE',
};
const kpi: SectionBlockSnapshot = {
  blockId: 'sales', type: 'unit.ozon-kpi', title: 'Оплаты',
  output: { revenue: 52512, refundsRub: 0, orders: 3, totalProfitRub: 99000 },
  config: { accountId: 'PRIVATE' }, aiContext: 'PRIVATE',
};
const cached = { summary: 'STALE', insights: [] };

test('12. Saved text never replaces live stock or sales and no detail leaks into reports mode', () => {
  const blocks = applyBlockReports([stock, kpi], { ledger: cached, sales: cached }, 'reports');
  const message = assembleSectionContext({ blocks });
  for (const word of ['PRIVATE', 'STALE', '817263', '99000', 'Себестоимость проданного']) assertNotContains(message, word);
  for (const word of ['103.05 ₽', '525.12 ₽', 'Возвраты денег — 0.00 ₽', 'Продано — 3 шт.']) assertContains(message, word);
  const raw = applyBlockReports([kpi], { sales: cached }, 'raw');
  assert(raw[0] === kpi, 'Explicit raw mode must use the current snapshot');
});

test('13. New period with empty data and transitive linked blocks never revive an old report', () => {
  const linked = { ...kpi, type: 'computed.sum', output: { value: 81237 } };
  const blocks = applyBlockReports([
    { ...linked, blockId: 'two', sources: ['one'] },
    { ...linked, blockId: 'one', sources: ['two', 'sales'] },
    { ...kpi, output: undefined },
  ], { sales: cached, one: cached, two: cached }, 'reports');
  const message = assembleSectionContext({ blocks });
  assertNotContains(message, 'STALE');
  assertNotContains(message, 'PRIVATE');
  assertNotContains(message, '81237');
  assertContains(message, 'Значения неизвестны');
});

test('14. Selected historical reports are dated separately from unavailable external live metrics', () => {
  const message = buildExternalSourcesContext([
    { mode: 'report', label: 'Архив', report: { ...cached, createdAt: '2026-01-01T22:00:00Z' } },
    { mode: 'blocks', label: 'Другой раздел', blocks: [kpi] },
  ]);
  assertContains(message, 'архивный ИИ-отчёт');
  assertContains(message, '02.01.2026');
  assertNotContains(message, 'PRIVATE');
});

// The route is loaded only after replacing every credential, database and
// model dependency. The test never sends a request to a real provider.
async function mockSectionRoute() {
  const load = createRequire(__filename);
  const undo: (() => void)[] = [];
  function stub(path: string, exports: object) {
    const filename = load.resolve('../src/lib/' + path);
    const old = load.cache[filename];
    undo.push(() => { load.cache[filename] = old; });
    load.cache[filename] = { ...module, id: filename, filename, loaded: true, exports };
  }
  let current = 'first';
  let historyFails = false;
  let calls = 0;
  let historyCalls = 0;
  let message = '';
  let system = '';
  const actor = { tenantId: 'tenant', userId: 'actor' };
  const server = { db: { select: () => ({ from: () => ({ where: () => ({
    limit: async () => [{ settings: {} }],
  }) }) }) } };
  stub('auth', { auth: async () => actor });
  stub('db/client', server);
  stub('env', { env: {} });
  stub('rate-limit', { rateLimit: async () => ({ ok: true }) });
  stub('ai/providers/ollama', {});
  stub('ai/user-keys', { getActiveCredentials: async () => ({
    source: 'user', enabled: true, apiKey: 'mock', baseUrl: 'mock', provider: 'mock',
  }) });
  stub('ai/providers/openai-compat', {
    async *streamOpenAICompat(args: { messages: { content: string }[] }) {
      calls++;
      system = args.messages[0].content;
      message = args.messages[1].content;
      yield { delta: 'OK', done: true };
    },
  });
  stub('workspaces/active', {
    getWorkspaceScope: async (tenant: string, user: string) => {
      assert(tenant === actor.tenantId && user === actor.userId, 'Untrusted actor');
      return { activeId: current, defaultId: 'default' };
    },
  });
  stub('ai/context-sources-queries', {
    resolveExternalSources: async (args: { tenantId: string; userId: string; workspace: { activeId: string }; selections: unknown[] }) => {
      assert(args.tenantId === actor.tenantId && args.userId === actor.userId, 'External actor mismatch');
      assert(args.workspace.activeId === current, 'External scope mismatch');
      assertNotContains(JSON.stringify(args.selections), 'FORGED');
      return [];
    },
  });
  stub('ai/block-reports-queries', {
    getLatestBlockReportsForPage: async (args: {
      tenantId: string; userId: string; blockIds: string[]; workspace: { workspaceId: string };
    }) => {
      historyCalls++;
      assert(args.tenantId === actor.tenantId && args.userId === actor.userId, 'History actor mismatch');
      assert(args.workspace.workspaceId === current, 'Wrong report workspace');
      assert(args.blockIds.join(',') === 'note', 'Financial report should not be queried');
      if (historyFails) throw new Error('PRIVATE');
      return { note: { ...cached, blockType: current === 'first' ? 'note' : 'stock.docs',
        createdAt: new Date('2026-01-02T00:00:00Z'), summary: current } };
    },
  });
  try {
    const { POST } = load('../src/app/api/ai/analyze-section/route.ts') as typeof import('../src/app/api/ai/analyze-section/route');
    const send = async (blocks: SectionBlockSnapshot[]) => {
      const request = new Request('http://localhost.invalid/', {
        method: 'POST',
        body: JSON.stringify({
          pageKey: 'warehouse', tenantId: 'FORGED', userId: 'FORGED', blocks,
          externalSources: [{ pageKey: 'board-test', mode: 'blocks', blocks: ['FORGED'] }],
        }),
      });
      const response = await POST(request as NextRequest);
      const reader = response.body!.getReader();
      while (!(await reader.read()).done) { /* consume mocked output */ }
      return response.status;
    };
    const note = { blockId: 'note', type: 'note', title: 'Пример', aiContext: 'PRIVATE' };
    assert(await send([stock, kpi]) === 200 && calls === 1 && historyCalls === 0, 'Unexpected cache access');
    assertContains(system, 'ReceivedBySeller');
    assertContains(system, 'не делай выводов о фактической прибыли');
    assertNotContains(message, 'PRIVATE');
    assertContains(message, '525.12 ₽');
    assert(await send([note, stock]) === 200 && historyCalls === 1, 'Scope read failed');
    assertContains(message, 'first');
    current = 'second';
    assert(await send([note, stock]) === 200 && historyCalls === 2, 'Scope switch failed');
    for (const text of ['first', 'second', 'PRIVATE']) assertNotContains(message, text);
    historyFails = true;
    assert(await send([note]) === 500 && calls === 3, 'History failure must not send raw input');
    assert(await send([note, note]) === 400 && calls === 3, 'Repeated block IDs must be rejected');
    assert(await send([{ ...note, aiContext: 'x'.repeat(6001) }]) === 400 && calls === 3, 'Oversized input accepted');
  } finally {
    for (const restore of undo.reverse()) restore();
  }
}

mockSectionRoute().then(() => {
  passed++;
  console.log('  ✓ 15. Mock section route verifies actor, workspace, freshness, privacy and request limits');
}).catch((error) => {
  failed++;
  console.error('  ✗ 15. Mock section route', error);
}).finally(() => {
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  if (failed > 0) process.exitCode = 1;
});
