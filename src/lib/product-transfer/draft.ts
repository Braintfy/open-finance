// PURPOSE: Compare persisted JSON drafts and reconcile concurrent seller edits at whole-record boundaries.
import { emptyDraft, MAX_DRAFT_BYTES, MAX_TEMPLATES, type Draft, type DraftRecord } from './model';

// JSONB may reorder object keys. JSON drops optional undefined object fields but
// preserves meaningful blanks, false, array order and explicit empty galleries.
export function sameDraftValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameDraftValue(v, b[i]));
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return (
    Object.keys(left).every((key) => sameDraftValue(left[key], right[key])) &&
    Object.keys(right).every((key) => right[key] === undefined || Object.hasOwn(left, key))
  );
}

export function draftLimitError(draft: Draft): string {
  if (draft.templates.length > MAX_TEMPLATES)
    return 'В черновике может быть до ' + MAX_TEMPLATES + ' шаблонов.';
  // Count exactly as Buffer.byteLength(JSON.stringify(draft)) on the server,
  // stopping early before a repeated bulk template creates one huge string.
  const encoder = new TextEncoder();
  let bytes = JSON.stringify(emptyDraft()).length;
  const limit = 'Черновик превысит 4 МБ. Выберите меньше товаров или сократите общие значения.';
  for (const group of [draft.templates, draft.edits, draft.subjects]) {
    let first = true;
    for (const key of Object.keys(group)) {
      const array = Array.isArray(group);
      const value = array ? group[Number(key)] : group[key];
      if (value === undefined) continue;
      const entry = (array ? '' : JSON.stringify(key) + ':') + JSON.stringify(value);
      bytes += encoder.encode(entry).byteLength + (first ? 0 : 1);
      if (bytes > MAX_DRAFT_BYTES) return limit;
      first = false;
    }
  }
  return '';
}

export type DraftConflictInfo = {
  server: DraftRecord;
  local: Draft;
  overlaps: string[];
  reason?: string;
};
type Reconciliation =
  | { kind: 'saved' }
  | { kind: 'unchanged' }
  | { kind: 'retry'; draft: Draft; merged: boolean }
  | { kind: 'conflict'; conflict: DraftConflictInfo };

const byId = (items: Draft['templates']) => Object.fromEntries(items.map((t) => [t.id, t]));

// A product, its subject-specific fields, permits and template snapshot form
// one unit. Never splice dates, permit numbers or confirmations from two edits.
export function reconcileDraft(
  base: DraftRecord,
  attempted: Draft,
  local: Draft,
  server: DraftRecord,
): Reconciliation {
  const remote = server.draft;
  if (sameDraftValue(local, remote)) return { kind: 'saved' };
  if (server.revision === base.revision && sameDraftValue(base.draft, remote))
    return { kind: 'unchanged' };
  // A save can commit despite a lost response. Later edits, including a
  // deliberate revert to the old value, must still be sent at the new revision.
  if (sameDraftValue(attempted, remote) || sameDraftValue(base.draft, remote))
    return { kind: 'retry', draft: local, merged: false };

  const overlaps: string[] = [];
  function merge<T>(
    before: Record<string, T>,
    submitted: Record<string, T>,
    ours: Record<string, T>,
    theirs: Record<string, T>,
    label: (id: string) => string,
  ): Record<string, T> {
    const result: Record<string, T> = {};
    for (const id of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      // Returning to the old value while a request is in flight is still a
      // change. Another writer may have saved on top of that unacknowledged request.
      const changed =
        !sameDraftValue(ours[id], before[id]) || !sameDraftValue(ours[id], submitted[id]);
      if (
        changed &&
        !sameDraftValue(theirs[id], before[id]) &&
        !sameDraftValue(ours[id], theirs[id])
      )
        overlaps.push(label(id));
      const value = changed ? ours[id] : theirs[id];
      if (value !== undefined) result[id] = value;
    }
    return result;
  }
  const initial = base.draft;
  const mine = byId(local.templates);
  const other = byId(remote.templates);
  const combined: Draft = {
    templates: Object.values(
      merge(
        byId(initial.templates),
        byId(attempted.templates),
        mine,
        other,
        (id) => 'Шаблон «' + (mine[id] ?? other[id]).name + '»',
      ),
    ),
    edits: merge(
      initial.edits,
      attempted.edits,
      local.edits,
      remote.edits,
      (id) => 'Товар Ozon № ' + id,
    ),
    subjects: merge(
      initial.subjects,
      attempted.subjects,
      local.subjects,
      remote.subjects,
      (id) => 'Категория Ozon ' + id,
    ),
  };
  if (
    sameDraftValue(initial.templates, local.templates) &&
    sameDraftValue(attempted.templates, local.templates)
  )
    combined.templates = remote.templates;
  // The draft doesn't hold the source catalog, so cross-tab category changes
  // and edits to individual products cannot be safely classified as disjoint.
  const categoriesAffected =
    !sameDraftValue(local.subjects, remote.subjects) &&
    !sameDraftValue(local.edits, remote.edits) &&
    ((!sameDraftValue(initial.subjects, remote.subjects) &&
      (!sameDraftValue(initial.edits, local.edits) ||
        !sameDraftValue(attempted.edits, local.edits))) ||
      ((!sameDraftValue(initial.subjects, local.subjects) ||
        !sameDraftValue(attempted.subjects, local.subjects)) &&
        !sameDraftValue(initial.edits, remote.edits)));
  const reason = categoriesAffected
    ? 'В одной вкладке изменены категории, в другой — товары. Выберите целиком одну версию.'
    : draftLimitError(combined);
  if (reason || overlaps.length)
    return {
      kind: 'conflict',
      conflict: { server, local: reason ? local : combined, overlaps, reason },
    };
  return sameDraftValue(combined, remote)
    ? { kind: 'saved' }
    : { kind: 'retry', draft: combined, merged: true };
}
