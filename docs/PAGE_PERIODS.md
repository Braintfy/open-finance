<!-- PURPOSE: Выбор периода страницы, собственных дат блоков и правил наследования. -->
# Периоды страницы и блоков

В 0.63.0 период страницы хранится в `PagePeriodContext`. У блока может быть собственный период. Для Ozon над сеткой указаны фактические даты по Москве. Кнопка «Прошлый месяц» выбирает предыдущий календарный месяц, «С начала месяца по вчера» исключает сегодняшний день. Обе сохраняют конкретные даты. Первого числа второй вариант совпадает с первым и скрыт. Скользящие варианты, например «30 дней», вычисляются заново.

- Ключ страницы — `page:<scope>:period:v2`, ключ блока — `block:<scope>:<instanceId>:period:v3`. `periodScope` включает организацию, рабочее пространство и страницу. Старые общие ключи не переиспользуются для управляемых раскладок Ozon. Значение `null` означает явный сброс.
- В настройках Ozon `periodMode = global` следует за страницей. `override` закрепляет собственные даты. В старых раскладках распознаём заданные вручную даты. Штатные пресеты, возникшие из значений по умолчанию, и незаполненный произвольный диапазон не считаются явным выбором. См. [правила](../src/lib/blocks/analytics-period.ts) и [раскладку](../src/lib/blocks/analytics-layout.ts).
- Начало и конец в интерфейсе включительны, в запросах `toDateExclusive` указывает на следующий день. Ограничение аналитики — 400 дней. Начинайте загрузку после `ready`, используйте календарь Москвы и отображайте реальный интервал. Сохраняйте доступные даты при пробелах. Отсутствующий день и ноль различаются.
- Девять блоков Ozon поддерживают периоды. Остатки по типу склада показывают снимок, диагностика проверяет последние 30 завершённых дней и прошлый месяц. «Сверка Ozon» работает с календарными месяцами независимо от длины графика. Подключённая вручную ячейка может ссылаться на другой раздел.

## Подключение нового блока к системе периодов

### 1. Импорт хука

```typescript
import { useBlockPeriod } from '@/lib/blocks/use-block-period';
```

### 2. Вызов в `Render`-функции блока

```typescript
const {
  ready,                 // дождаться гидратации перед запросом
  period,                // effective PagePeriodValue (для fetch / display)
  source,                // 'global' | 'override'
  override,              // PeriodOverride | null
  setOverride,           // (next: PeriodOverride | null) => void
  resetToGlobal,         // shortcut: setOverride(null)
  isOverride,            // shortcut: override !== null
} = useBlockPeriod({
  instanceId: instance.id,
  configOverride: cfg.defaultPeriodOverride ?? null,   // необязательный период из раскладки
  onConfigChange: (next) =>                            // sync обратно в config (опционально)
    onConfigChange?.({ ...cfg, defaultPeriodOverride: next }),
  defaultMode: 'global',                               // блок по дефолту наследует global
});
```

### 3. Использовать `period` для fetch

```typescript
const params = new URLSearchParams({
  preset: period.preset,
  ...(period.customFrom && { from: period.customFrom }),
  ...(period.customTo && { to: period.customTo }),
});
const res = await fetch(`/api/something?${params}`);
```

Проверяйте `ready` и включайте его в зависимости вместе с периодом, магазином и областью доступа. Для блоков Ozon передавайте `configMode: cfg.periodMode` и `configOverride: ozonPeriodOverride(cfg)`, сохраняйте через `ozonPeriodPatch`. Параметры источников ссылок собирайте через `dashboardPeriodSearch` и проверяйте на сервере перед чтением раскладок. Для связей с другими страницами передаются их календарные периоды в пределах 512 символов и 16 дополнительных страниц. При превышении лимита периоды, которые не удалось передать, считаются неизвестными. Если старая ссылка на блок с другой страницы была сохранена без ключа страницы, выберите источник повторно.

### 4. Inline UI: PeriodPicker + lock-badge

```tsx
<PeriodPicker
  value={{ preset: period.preset, customFrom: period.customFrom, customTo: period.customTo }}
  onChange={(v) =>
    setOverride({
      preset: v.preset,
      customFrom: v.customFrom ?? null,
      customTo: v.customTo ?? null,
    })
  }
  compact
/>
{isOverride && (
  <button
    type="button"
    onClick={resetToGlobal}
    className="inline-flex h-5 items-center gap-0.5 rounded bg-amber-50 px-1.5 text-[10px] ..."
    title="Локальный период этого блока. Клик — вернуться к периоду страницы."
  >
    <Lock className="h-2.5 w-2.5" />
    свой
  </button>
)}
```

### 5. Регистрация в `BlockDef.usesPeriod`

В `src/lib/blocks/registry.ts` в `BLOCK_META` добавьте `usesPeriod: true` для своего блока. Это нужно, чтобы:

- `PagePeriodHeader` автоматически появлялся на странице при наличии вашего блока (через `pageHasGlobalBoundBlocks`).
- Будущие тулзы могли быстро узнать какие блоки используют период.

---

## Как снять закреплённые даты

Для отдельного блока вызовите `resetToGlobal()`. «Применить ко всем» вызывает массовый сброс через `PagePeriodContext`. При сохранении раскладки изменяются только параметры периода у блоков с `usesPeriod`. Источники, формулы, настройки, позиции и идентификаторы других рабочих пространств остаются прежними. Проверки находятся в `test-analytics-period.ts` и `test-analytics-formulas.ts`.

## Архитектура (упрощённая диаграмма)

```mermaid
flowchart TB
  subgraph page ["Page"]
    Provider["PagePeriodProvider (pageKey)"]
    Header["PagePeriodHeader<br/>master picker + warning + reset btn"]
    Provider --> Header
  end

  subgraph block ["Block component"]
    UBP["useBlockPeriod"]
    UBP --> persisted["usePersistedPeriodWithGlobal<br/>(localStorage block-level)"]
    UBP --> effective["useEffectivePeriod<br/>(merge с PagePeriodContext)"]
    UBP --> registry["PagePeriodContext.registerBlock"]
  end

  Provider <-- effective
  Header <-- registry

  UBP --> API["API: /api/...?preset=...&from=...&to=..."]
```

---

## Migration cheat-sheet (для существующих блоков)

| Старый код                             | Новый код                                              |
|----------------------------------------|--------------------------------------------------------|
| `usePersistedPeriodValue({ initial })` | `useBlockPeriod({ instanceId, defaultMode: 'global', configOverride })` |
| `period.preset`/`.customFrom`/`.customTo` | `period.preset`/`.customFrom`/`.customTo`              |
| `setValue(v)`                          | `setOverride({ preset, customFrom, customTo })`        |
| —                                      | `isOverride && <LockBadge />` для UI                   |

---

## Что НЕ изменилось

- `PagePeriodContext` API основной (`value`, `setValue`, `reset`) — обратная совместимость.
- `useEffectivePeriod(instanceId, override)` всё ещё работает напрямую — для блоков, которые управляют override'ом сами (например `kpi.grid` с per-cell override).
- `usePersistedPeriod` / `usePersistedPeriodValue` / `usePersistedPeriodWithGlobal` — публичные, но новый код должен идти через `useBlockPeriod`.

---

## История

- **v0.63.0** — единый календарь Ozon, изоляция по рабочим пространствам, общий сброс и ссылки между страницами.
- **v0.23** — введён `useBlockPeriod`, registry + mass-reset, warning chip, `usesPeriod` flag.
- **v0.22.x** — `usePersistedPeriodValue` (local), `usePersistedPeriodWithGlobal` (hybrid).
- **v0.20.x** — введён `PagePeriodProvider`.
