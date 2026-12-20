// PURPOSE: Validate calendar filters and distinguish an explicit Ozon pin from a schema default.
import { addDays, addMonths, diffDays, isIsoDate, monthOf, mskDayOf } from '@/lib/metrics/period';
import { resolveOzonQueryPeriod } from '@/lib/marketplaces/ozon/query-period';
import type { PeriodPreset, PeriodValue } from './period-resolver';

export type DashboardPeriod = Required<PeriodValue>;
export type PeriodMode = 'global' | 'override';
export const OZON_MAX_PERIOD_DAYS = 400; // validSalesRequest uses the same inclusive limit.
export const PERIOD_PRESETS: PeriodPreset[] = ['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom'];

export function customPeriodError(from: unknown, to: unknown, maxDays?: number): string | null {
  if (!from || !to) return 'Укажите обе даты.';
  if (!isIsoDate(from) || !isIsoDate(to) || to === '9999-12-31') return 'Проверьте даты.';
  if (from > to) return 'Дата начала позже даты окончания.';
  if (maxDays && diffDays(from, to) >= maxDays) return `Выберите период до ${maxDays} дней включительно.`;
  return null;
}

/** Only return complete selections. Never let a partial custom range turn into 30 days. */
export function parsePeriodValue(raw: unknown, maxDays?: number): DashboardPeriod | null {
  if (!raw || typeof raw !== 'object') return null;
  const { preset, customFrom: from, customTo: to } = raw as Partial<DashboardPeriod>;
  if (!preset || !PERIOD_PRESETS.includes(preset)) return null;
  if (preset !== 'custom') return { preset, customFrom: null, customTo: null };
  // Legacy product-table inputs used new Date(calendarDate).toISOString().
  const calendar = (s: unknown) => typeof s === 'string' ? s.replace(/T00:00:00(?:\.000)?Z$/, '') : '';
  const customFrom = calendar(from);
  const customTo = calendar(to);
  if (!customFrom || !customTo || customPeriodError(customFrom, customTo, maxDays)) return null;
  return { preset, customFrom, customTo };
}

/** Old layouts always contained a default preset (7d for KPI, 30d otherwise). */
export function ozonPeriodOverride(raw: unknown, legacyDefault?: '7d' | '30d'): DashboardPeriod | null {
  if (!raw || typeof raw !== 'object') return null;
  const { periodMode, periodPreset, customFrom, customTo } = raw as Record<string, unknown>;
  if (periodMode === 'global') return null;
  const builtIn = legacyDefault ? periodPreset === legacyDefault : periodPreset === '7d' || periodPreset === '30d';
  if (periodMode !== 'override' && builtIn) return null;
  return parsePeriodValue({ preset: periodPreset, customFrom, customTo }, OZON_MAX_PERIOD_DAYS);
}

export function ozonPeriodPatch(next: PeriodValue | null) {
  const value = parsePeriodValue(next, OZON_MAX_PERIOD_DAYS);
  if (next !== null && !value) throw new RangeError('Некорректный период Ozon');
  return {
    periodMode: value ? 'override' as const : 'global' as const,
    periodPreset: value?.preset ?? 'mtd',
    customFrom: value?.customFrom ?? null,
    customTo: value?.customTo ?? null,
  };
}

/** Format the actual inclusive Moscow dates, independent of the browser time zone. */
export function formatPeriodDates(value: PeriodValue, now?: Date): string {
  const selected = parsePeriodValue(value);
  if (!selected) return '';
  const period = resolveOzonQueryPeriod(selected.preset, selected.customFrom, selected.customTo, { now });
  const end = addDays(period.toDateExclusive, -1);
  const format = (date: string) => date.split('-').reverse().join('.');
  return period.fromDate === end ? format(end) : `${format(period.fromDate)} – ${format(end)}`;
}

export function periodScope(pageKey: string, tenantId?: string, workspaceId?: string): string {
  return [tenantId ?? '', workspaceId ?? '', pageKey].map(encodeURIComponent).join(':');
}

export function pagePeriodKey(scope: string): string {
  return `page:${scope}:period:v2`;
}

export function blockPeriodKey(scope: string, instanceId: string): string {
  return `block:${scope}:${encodeURIComponent(instanceId)}:period:v3`;
}

/** Updated layout settings supersede older browser pins, including legacy v2 resets. */
export function resolveBlockPeriod(
  mode: PeriodMode | undefined,
  initial: DashboardPeriod | null,
  stored: DashboardPeriod | null | undefined,
): DashboardPeriod | null {
  if (mode === 'global') return null;
  if (mode === 'override' || stored === undefined) return initial;
  return stored;
}

/** Explicit null is a saved reset. Only an absent scoped record may consult legacy storage. */
export function readStoredPeriod(
  storage: Pick<Storage, 'getItem'>,
  key: string,
  legacyKey: string,
  maxDays?: number,
): DashboardPeriod | null | undefined {
  try {
    const raw = storage.getItem(key) ?? storage.getItem(legacyKey);
    if (raw === null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return parsed === null ? null : parsePeriodValue(parsed, maxDays) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Resolve the two shortcuts on click. A saved selection represents these exact calendar dates. */
export function closedMonthSelection(kind: 'previous' | 'throughYesterday', now = new Date()): DashboardPeriod {
  const today = mskDayOf(now);
  const current = monthOf(today);
  const full = kind === 'previous' || current === today;
  return {
    preset: 'custom',
    customFrom: full ? addMonths(current, -1) : current,
    customTo: addDays(full ? current : today, -1),
  };
}

const PAGE_NAME = /^[a-z0-9_-]{1,64}$/i;
const EXTRA_PAGES = 16;
const SEARCH_LIMIT = 512;

/** Only read scoped v2 calendar records. Never reuse a legacy key from a different workspace. */
export function storedSourcePeriods(
  storage: Pick<Storage, 'key' | 'length' | 'getItem'>,
  prefix: string, ozonPage: string,
) {
  const pages = new Map<string, DashboardPeriod>();
  const start = 'page:' + prefix;
  const end = ':period:v2';
  // Bound local storage enumeration as well as the request. A truncated
  // selection must never make an unknown source look like an MTD source.
  const limit = Math.min(storage.length, 1024);
  for (let i = 0; i < limit; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(start) || !key.endsWith(end)) continue;
    const page = key.slice(start.length, -end.length);
    if (!PAGE_NAME.test(page) || page === 'dashboard' || page === ozonPage) continue;
    const period = readStoredPeriod(storage, key, key, OZON_MAX_PERIOD_DAYS);
    if (period && period.preset !== 'mtd') pages.set(page, period);
    if (pages.size > EXTRA_PAGES) break;
  }
  return { pages, partial: storage.length > limit || pages.size > EXTRA_PAGES };
}

/** Select periods only. No client input can add layouts, workspaces or accounts to the server query. */
export function dashboardPeriodSearch(
  ozon?: PeriodValue | null, home?: PeriodValue | null,
  extra?: ReturnType<typeof storedSourcePeriods>,
) {
  const params = new URLSearchParams();
  for (const [key, value] of [['ozon', ozon], ['home', home]] as const) {
    const period = parsePeriodValue(value, OZON_MAX_PERIOD_DAYS);
    if (!period) continue;
    params.set(key + 'Preset', period.preset);
    if (period.preset === 'custom') {
      params.set(key + 'From', period.customFrom!);
      params.set(key + 'To', period.customTo!);
    }
  }
  if (extra) {
    let partial = extra.partial;
    let count = 0;
    for (const [page, value] of extra.pages) {
      const period = parsePeriodValue(value, OZON_MAX_PERIOD_DAYS);
      if (!period || !PAGE_NAME.test(page)) { partial = true; continue; }
      if (period.preset === 'mtd') continue;
      const key = 'p.' + page;
      params.set(key, period.preset === 'custom' ? period.customFrom + '_' + period.customTo : period.preset);
      if (++count > EXTRA_PAGES || params.toString().length + '&partial=1?'.length > SEARCH_LIMIT) {
        params.delete(key);
        partial = true;
        break;
      }
    }
    if (partial) params.set('partial', '1');
  }
  return params.size ? '?' + params : '';
}

const DEFAULT_SELECTION: DashboardPeriod = { preset: 'mtd', customFrom: null, customTo: null };

export function ozonDashboardSelection(params: URLSearchParams, key: 'ozon' | 'home' = 'ozon'): DashboardPeriod | null {
  const preset = params.get(key + 'Preset');
  const customFrom = params.get(key + 'From');
  const customTo = params.get(key + 'To');
  if (preset === null && customFrom === null && customTo === null) return DEFAULT_SELECTION;
  if (preset !== 'custom' && (customFrom !== null || customTo !== null)) return null;
  return parsePeriodValue({ preset, customFrom, customTo }, OZON_MAX_PERIOD_DAYS);
}

/** Validate the entire query before loading layouts. Older clients omit one or both periods. */
export function dashboardPeriodSelector(search: string, ozonPage: string) {
  if (search.length > SEARCH_LIMIT) return null;
  const params = new URLSearchParams(search);
  const seen = new Set<string>();
  const pages = new Map<string, DashboardPeriod>();
  for (const [key, value] of params) {
    if (seen.has(key) || value.length > 24) return null;
    seen.add(key);
    if (/^(?:ozon|home)(?:Preset|From|To)$/.test(key) || (key === 'partial' && value === '1')) continue;
    const page = key.slice(2);
    if (!key.startsWith('p.') || !PAGE_NAME.test(page) || page === ozonPage || page === 'dashboard' ||
        pages.size >= EXTRA_PAGES) return null;
    const bounds = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/.exec(value);
    const period = parsePeriodValue(bounds
      ? { preset: 'custom', customFrom: bounds[1], customTo: bounds[2] }
      : { preset: value }, OZON_MAX_PERIOD_DAYS);
    if (!period) return null;
    pages.set(page, period);
  }
  const ozon = ozonDashboardSelection(params);
  const home = ozonDashboardSelection(params, 'home');
  if (!ozon || !home) return null;
  return (pageKey: string) => pageKey === ozonPage ? ozon : pageKey === 'dashboard' ? home
    : pages.get(pageKey) ?? (params.has('partial') ? null : DEFAULT_SELECTION);
}

export function effectiveOzonConfig(type: string, config: Record<string, unknown>, global: DashboardPeriod | null) {
  if (!/^unit\.ozon-(kpi|chart|analytics|top-ads|warehouse-clusters|search-phrases|campaigns|abc|ai-insights)$/.test(type)) {
    return config;
  }
  const period = ozonPeriodOverride(config, type === 'unit.ozon-kpi' ? '7d' : '30d') ?? global;
  if (!period) return { ...config, periodPreset: null, customFrom: null, customTo: null };
  return { ...config, periodPreset: period.preset, customFrom: period.customFrom, customTo: period.customTo };
}
