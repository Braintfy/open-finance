// PURPOSE: Smoke-тест src/lib/metrics/tax-profile.ts: выбор профиля на год (несколько в году,
// унаследованный, пусто, 1 января) и валидация. Запуск: pnpm -s tsx scripts/test-metrics-tax-profile.ts

import {
  pickTaxProfileForYear,
  toTaxProfile,
  validateTaxProfile,
  type BizTaxProfile,
} from '../src/lib/metrics/tax-profile';

let passed = 0;
let failed = 0;

function ok(label: string, cond: boolean, hint?: string) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    passed += 1;
  } else {
    console.log(`  ✗ ${label}${hint ? ' — ' + hint : ''}`);
    failed += 1;
  }
}

function eq(label: string, actual: unknown, expected: unknown) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  ok(label, same, same ? undefined : `получено ${JSON.stringify(actual)}, ожидалось ${JSON.stringify(expected)}`);
}

function prof(validFrom: string, rateBp = 600): BizTaxProfile {
  return { validFrom, mode: 'usn_income', rateBp, minTaxBp: 100, vatRateBp: 0, incomeBase: 'buyer_price', note: null };
}

console.log('\n=== pickTaxProfileForYear ===');
{
  eq('пусто → null', pickTaxProfileForYear([], 2026), null);
  eq('несколько в году → самый ранний', pickTaxProfileForYear([prof('2026-07-01', 700), prof('2026-03-01', 600), prof('2026-11-01', 800)], 2026)?.validFrom, '2026-03-01');
  eq('только прошлый год → унаследованный', pickTaxProfileForYear([prof('2025-02-10')], 2026)?.validFrom, '2025-02-10');
  eq('несколько в прошлом → последний до года', pickTaxProfileForYear([prof('2023-01-01'), prof('2025-09-01'), prof('2024-05-05')], 2026)?.validFrom, '2025-09-01');
  eq('есть в году → унаследованный игнорируется', pickTaxProfileForYear([prof('2025-09-01', 100), prof('2026-05-01', 200)], 2026)?.rateBp, 200);
  eq('valid_from 1 января → этот год', pickTaxProfileForYear([prof('2025-06-01', 100), prof('2026-01-01', 200)], 2026)?.rateBp, 200);
  eq('31 декабря прошлого года → унаследованный', pickTaxProfileForYear([prof('2025-12-31', 300)], 2026)?.rateBp, 300);
  eq('только будущее → null', pickTaxProfileForYear([prof('2027-01-01')], 2026), null);
  eq('порядок входа не важен', pickTaxProfileForYear([prof('2026-08-01'), prof('2026-02-01')], 2026)?.validFrom, '2026-02-01');
  eq('кривая дата игнорируется', pickTaxProfileForYear([prof('мусор'), prof('2025-01-01')], 2026)?.validFrom, '2025-01-01');
  eq('toTaxProfile', toTaxProfile(prof('2026-01-01', 1500)), { mode: 'usn_income', rateBp: 1500, minTaxBp: 100 });
}

console.log('\n=== validateTaxProfile ===');
{
  eq('валидный профиль', validateTaxProfile(prof('2026-01-01')), []);
  eq('ставки 0 и 10000 допустимы', validateTaxProfile({ ...prof('2026-01-01'), rateBp: 0, minTaxBp: 10000 }), []);
  ok('rateBp 10001', validateTaxProfile({ ...prof('2026-01-01'), rateBp: 10001 }).length === 1);
  ok('rateBp -1', validateTaxProfile({ ...prof('2026-01-01'), rateBp: -1 }).length === 1);
  ok('rateBp дробный', validateTaxProfile({ ...prof('2026-01-01'), rateBp: 6.5 }).length === 1);
  ok('rateBp строка', validateTaxProfile({ ...prof('2026-01-01'), rateBp: '600' }).length === 1);
  ok('неизвестный mode (osno)', validateTaxProfile({ ...prof('2026-01-01'), mode: 'osno' }).length === 1);
  ok('неверная incomeBase', validateTaxProfile({ ...prof('2026-01-01'), incomeBase: 'x' }).length === 1);
  ok('несуществующая дата', validateTaxProfile({ ...prof('2026-02-30') }).length === 1);
  ok('дата не в формате', validateTaxProfile({ ...prof('01.01.2026') }).length === 1);
  ok('не объект', validateTaxProfile(null).length === 1);
  ok('несколько ошибок сразу', validateTaxProfile({ mode: 'x', rateBp: -5 }).length >= 4);
}

console.log(`\nИтого: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
