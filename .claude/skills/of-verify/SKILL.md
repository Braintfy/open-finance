---
name: of-verify
version: 1.0.0
description: |
  Verify Open Finance changes: typecheck → build (with stale .next handling) → domain smoke tests.
  TRIGGER when: user says «проверь», «верификация», «прогони проверку», after any non-trivial code change in this repo, or as the verify step of a feature workflow.
  DO NOT TRIGGER when: only docs/markdown changed, or verification already ran on the current working tree state.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Верификация изменений Open Finance

## Шаги

### 1. Определить домен изменений

```bash
git status --short
git diff --stat
```

### 2. Typecheck (быстрый сигнал)

```bash
pnpm typecheck
```

### 3. Build (обязателен для значимых правок — ESLint ловит rules-of-hooks)

Если менялись **экспорты** в `src/lib/blocks/catalog/**` (добавление/удаление/переименование, особенно в общих types-файлах) — СНАЧАЛА:

```bash
rm -rf .next
```

Затем:

```bash
pnpm build
```

**Известные ложные падения (не искать ошибку в коде):**

- `Element type is invalid: ... got: undefined` на prerender (`/_not-found` и др.) при зелёном typecheck → stale `.next`: `rm -rf .next && pnpm build`.
- `PageNotFoundError: Cannot find module for page` на «Collecting page data» сразу после `rm -rf .next` → flaky worker: просто повторить `pnpm build` (тёплый кэш).

### 4. Smoke-тесты по домену

Выбрать релевантные из `scripts/test-*.ts` (карта доменов — `.claude/skills/of-run-tests/SKILL.md`):

```bash
pnpm tsx scripts/test-<name>.ts
```

Для расчётов Ozon сверить таблицу, KPI, ABC и сумму точек графика на одинаковом завершённом периоде. Включить несколько штук, возврат в другой день, пустое окно и чужой кабинет. Проверить `test-ozon-sales.ts` и `test-ozon-perf-expense.ts`. Данные кабинета в git не сохранять.

Все тест-скрипты возвращают exit code 1 при провале. **Грабля:** `pnpm tsx` в песочнице падает с `EPERM listen` — запускать без sandbox.

При изменениях HTTPS на Mac проверить `bash deploy/macos/check-https.sh` на сервере и открыть закладку Ozon с ПК без сессии. См. `docs/DEPLOY_MAC.md` §7.

### 5. Cross-tenant гейт (если дифф трогает данные)

Если менялись `src/app/api/**`, `src/lib/*/queries.ts`, `src/lib/db/**` или guards:

```bash
pnpm check:tenant-isolation
```

Единственная автоматическая проверка на утечку между тенантами (`docs/TENANT_SCOPING.md`). Фейл — блокер, не предупреждение. Если менялась схема БД — дополнительно сверить, что новая миграция попала в `drizzle/meta/_journal.json` (процедура — `.claude/skills/of-db-migrate/SKILL.md` §1.1).

### 6. Скан управляющих символов (дёшево, ловит молчаливую порчу файлов)

```bash
python3 -c "
import os
skip={'node_modules','.next','.git'}
bad=[]
for r,d,f in os.walk('.'):
    d[:]=[x for x in d if x not in skip]
    for n in f:
        if n.endswith(('.ts','.tsx','.md','.mdc','.sql','.json','.sh')):
            p=os.path.join(r,n)
            try:
                if b'\x00' in open(p,'rb').read(): bad.append(p)
            except: pass
print('файлов с NUL:', bad or 0)"
```

Ожидается `0`. Непустой список — **блокер**: буквальный NUL-байт в исходнике делает файл «бинарным» для `git` и `grep` (`file` показывает «data», диффы — «Binary files differ»), при этом typecheck, build и тесты молчат. За проект случалось трижды, каждый раз при генерации кода. Чинить заменой на эскейп (`\x00`/`\0`).

Не использовать для поиска `grep $'\x00'` — bash не передаёт NUL в аргументе, паттерн становится пустым и матчит всё.

### 7. Вердикт

Сообщить: typecheck ок/нет, build ок/нет (с упоминанием перезапусков из-за кэша), результаты тестов `N passed, M failed` по каждому, результат `check:tenant-isolation` (или почему он не применим к этому диффу), результат NUL-скана. Провалы цитировать, не пересказывать.
