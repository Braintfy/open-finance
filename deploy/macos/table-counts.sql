-- PURPOSE: Точное число строк каждой таблицы схем public и drizzle — эталон для
-- проверки переноса и восстановления (export-from-pc.ps1, import-on-mac.sh,
-- of-backup.sh). Вывод: «схема.таблица число», по алфавиту.
select table_schema || '.' || table_name,
       (xpath('/row/c/text()',
              query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name),
                           false, true, '')))[1]::text::bigint
from information_schema.tables
where table_schema in ('public', 'drizzle')
  and table_type = 'BASE TABLE'
order by 1;
