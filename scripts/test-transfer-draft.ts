// PURPOSE: Check draft byte limits and concurrent edit recovery using synthetic data only.
// Run with pnpm tsx scripts/test-transfer-draft.ts
import { deepStrictEqual as equal, ok } from 'node:assert/strict';
import { draftLimitError, reconcileDraft, sameDraftValue } from '../src/lib/product-transfer/draft';
import {
  blankEdit,
  emptyDraft,
  MAX_DRAFT_BYTES,
  MAX_TEMPLATES,
  type Draft,
  type TransferTemplate,
} from '../src/lib/product-transfer/model';

let passed = 0;
function test(name: string, run: () => void) {
  try {
    run();
    passed++;
  } catch (error) {
    throw new Error(name, { cause: error });
  }
}
function template(id: string, title: string): TransferTemplate {
  return { id, name: title, replace: false, subjectId: 15, values: { title } };
}
const edit = (title: string) => ({ ...blankEdit(), manual: { title }, subjectId: 15 });
const item = (title: string): Draft => ({ ...emptyDraft(), edits: { 1: edit(title) } });
function compare(before: Draft, local: Draft, remote: Draft, attempted = local, revision = 5) {
  return reconcileDraft({ revision: 4, draft: before }, attempted, local, {
    revision,
    draft: remote,
  });
}

test('The server can reorder object keys and omit optional undefined values', () => {
  const local = {
    ...emptyDraft(),
    edits: {
      1: {
        manual: { title: 'Карточка', description: 'Образец' },
        subjectId: 15,
        template: {},
        photos: undefined,
      },
    },
  };
  const remote = {
    subjects: {},
    templates: [],
    edits: {
      1: {
        template: {},
        manual: { description: 'Образец', title: 'Карточка' },
        subjectId: 15,
      },
    },
  };
  equal(compare(emptyDraft(), local, remote), { kind: 'saved' });
  ok(sameDraftValue(local, remote) && sameDraftValue(remote, local));
});
test('Manual clears, gallery order and template priority are meaningful', () => {
  for (const [a, b] of [
    [{ manual: {} }, { manual: { title: '' } }],
    [{ photos: ['a', 'b'] }, { photos: ['b', 'a'] }],
    [{ photos: undefined }, { photos: [] }],
    [{ replace: false }, { replace: true }],
  ])
    ok(!sameDraftValue(a, b) && !sameDraftValue(b, a));
});
test('A failed request without a commit is not silently treated as successful', () => {
  const old = item('До');
  equal(compare(old, item('После'), old, item('После'), 4), { kind: 'unchanged' });
});
test('Later moves survive a lost response, including an intentional undo', () => {
  const base = item('До');
  const sent = item('Сохранено без ответа');
  for (const next of [item('Следующая правка'), base])
    equal(compare(base, next, structuredClone(sent), sent), {
      kind: 'retry',
      draft: next,
      merged: false,
    });
});
test('Do not lose an undo when another tab saves after the unacknowledged write', () => {
  const before = item('До');
  const sent = item('Первая правка');
  const remote = structuredClone(sent);
  remote.edits[2] = edit('После в другой вкладке');
  const result = compare(before, before, remote, sent, 6);
  ok(result.kind === 'conflict');
  equal(result.conflict.local.edits, { 1: before.edits[1], 2: remote.edits[2] });
});
test('Adding a product should not reorder recently updated templates from the server', () => {
  const first = template('a', 'Первый');
  const old = template('b', 'Второй');
  const newer = template('b', 'Второй изменён');
  const before = { ...emptyDraft(), templates: [first, old] };
  const remote = { ...emptyDraft(), templates: [newer, first] };
  const local = { ...item('Карточка'), templates: before.templates };
  const result = compare(before, local, remote);
  ok(result.kind === 'retry');
  equal(result.draft.templates, [newer, first]);
});
test('A concurrent different edit of the same product prompts for an explicit decision', () => {
  const remote = item('Другая вкладка');
  const local = item('Здесь');
  const result = compare(item('До'), local, remote);
  ok(result.kind === 'conflict');
  equal(result.conflict.server, { revision: 5, draft: remote });
  equal(result.conflict.local, local);
  equal(result.conflict.overlaps.length, 1);
});
test('One permit cannot combine a new number with a date from the other tab', () => {
  const base = item('Образец');
  const local = structuredClone(base);
  const remote = structuredClone(base);
  local.edits[1].manual.docNumber = 'Д-123';
  remote.edits[1].manual.docStart = '2026-06-01';
  remote.edits[2] = edit('Другое изменение');
  const original = JSON.stringify([base, local, remote]);
  const result = compare(base, local, remote);
  ok(result.kind === 'conflict');
  equal(result.conflict.local.edits, { 1: local.edits[1], 2: remote.edits[2] });
  equal(JSON.stringify([base, local, remote]), original);
});
test('Independent products, template and category changes merge without dropping records', () => {
  const base = item('Первый');
  const local = item('Мой');
  const remote = {
    ...base,
    edits: { ...base.edits, 2: edit('Другой') },
    templates: [template('a', 'Шаблон')],
  };
  const result = compare(base, local, remote);
  ok(result.kind === 'retry' && result.merged);
  equal(result.draft, { ...remote, edits: { 1: local.edits[1], 2: remote.edits[2] } });
  const categories = compare(
    emptyDraft(),
    { ...emptyDraft(), subjects: { '1:2': 8 } },
    { ...emptyDraft(), subjects: { '1:3': 9 } },
  );
  ok(categories.kind === 'retry');
  equal(categories.draft.subjects, { '1:2': 8, '1:3': 9 });
});
test('Concurrent template deletion and modification conflict in both directions', () => {
  const base = { ...emptyDraft(), templates: [template('a', 'До')] };
  const changed = { ...emptyDraft(), templates: [template('a', 'После')] };
  for (const [local, remote] of [
    [changed, emptyDraft()],
    [emptyDraft(), changed],
  ]) {
    const result = compare(base, local, remote);
    ok(result.kind === 'conflict');
    equal(result.conflict.local, local);
    equal(result.conflict.overlaps.length, 1);
  }
});
test('Deleting one template does not restore another template deleted elsewhere', () => {
  const a = template('a', 'А');
  const b = template('b', 'Б');
  const withTemplates = (...templates: TransferTemplate[]) => ({ ...emptyDraft(), templates });
  const result = compare(withTemplates(a, b), withTemplates(a), withTemplates(b));
  ok(result.kind === 'retry');
  equal(result.draft.templates, []);
});
test('New categories and concurrent changes to a product may be dependent', () => {
  const remote = { ...emptyDraft(), subjects: { '1:2': 15 } };
  const local = item('Товар');
  const result = compare(emptyDraft(), local, remote);
  ok(result.kind === 'conflict' && result.conflict.reason);
  equal(result.conflict.local, local);
});
test('Merged limits require an explicit decision when two valid drafts would overflow', () => {
  const templates = Array.from({ length: MAX_TEMPLATES }, (_, i) => template(String(i), 'Шаблон'));
  const local = { ...emptyDraft(), templates };
  const other = { ...emptyDraft(), templates: [template('other', 'Другой')] };
  equal(draftLimitError(local), '');
  const result = compare(emptyDraft(), local, other);
  ok(result.kind === 'conflict' && result.conflict.reason);
  equal(result.conflict.local, local);
});
test('UTF-8 accounting matches server byte length at the limit, including escapes', () => {
  const draft: Draft = {
    templates: [template('a', 'Пример "А"')],
    edits: {},
    subjects: { '2:4': 15 },
  };
  const text = 'Я'.repeat(40_000);
  for (let i = 1; i < 53; i++)
    draft.edits[i] = { ...blankEdit(), template: { description: text }, photos: undefined };
  draft.edits[53] = { ...blankEdit(), manual: { description: 'Первая строка\n"Вторая" 📄' } };
  const remaining = MAX_DRAFT_BYTES - Buffer.byteLength(JSON.stringify(draft));
  ok(remaining > 0 && remaining < 100_000);
  draft.edits[53].manual.description += 'x'.repeat(remaining);
  equal(Buffer.byteLength(JSON.stringify(draft)), MAX_DRAFT_BYTES);
  equal(draftLimitError(draft), '');
  draft.edits[53].manual.description += 'x';
  ok(draftLimitError(draft));
  equal(draftLimitError(item('Новая правка')), '');
});
console.log('Transfer draft: ' + passed + ' passed');
