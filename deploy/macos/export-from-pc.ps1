# PURPOSE: Собирает на Windows-ПК пакет переноса на Mac-сервер: свежий дамп базы
# из Docker, число строк по таблицам, .env.local (ключи шифрования!), SERVER.local.md,
# бизнес-файлы .local/private и sha256 всего этого. С -MacHost сразу отправляет
# пакет по SSH (scp) — секреты не покидают домашнюю сеть и не попадают в git.
#
#   powershell -ExecutionPolicy Bypass -File deploy\macos\export-from-pc.ps1
#   powershell -ExecutionPolicy Bypass -File deploy\macos\export-from-pc.ps1 -MacHost firay@of-server.local
#   (база на ПК называется иначе — добавить -Db <имя>, например -Db openfinance_dev)
#
# Пакет: .local\mac-transfer\<метка>\ (каталог вне git). На Mac его разворачивает
# deploy/macos/import-on-mac.sh. Канон — docs/DEPLOY_MAC.md, раздел «Перенос базы с ПК».
# Совместим с Windows PowerShell 5.1: без ??, без -AsByteStream.

param(
  [string]$MacHost = '',
  [string]$Container = 'openfinance-postgres',
  [string]$Db = 'openfinance',
  [string]$DbUser = 'openfinance_user'
)
$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $repo ".local\mac-transfer\$stamp"
$utf8 = New-Object System.Text.UTF8Encoding $false

function Write-Lf([string]$path, [string[]]$lines) {
  # Только LF и UTF-8 без BOM: файлы читает bash на Mac.
  [System.IO.File]::WriteAllText($path, (($lines -join "`n") + "`n"), $utf8)
}
function Invoke-Native([string]$what, [scriptblock]$cmd) {
  $res = & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$what — код $LASTEXITCODE" }
  return $res
}

Write-Host '→ 1. Postgres в Docker'
$running = docker inspect -f '{{.State.Running}}' $Container 2>$null
if ($running -ne 'true') { throw "контейнер $Container не запущен: запустите Docker Desktop и 'docker compose --env-file .env.local up -d postgres'" }

$active = Invoke-Native 'проверка синка' { docker exec $Container psql -U $DbUser -d $Db -tAc "select count(*) from ozon_sync_jobs where status in ('pending','running')" }
if ("$active".Trim() -ne '0') { throw "идёт синк Ozon ($active job) — дождитесь окончания, иначе дамп поймает половину данных" }

New-Item -ItemType Directory -Force $out | Out-Null

Write-Host '→ 2. дамп базы'
# Дамп пишется внутри контейнера и забирается docker cp: перенаправление > в
# PowerShell 5.1 портит двоичные данные (docs/LOCAL_RUN.md).
Invoke-Native 'pg_dump' { docker exec $Container pg_dump -U $DbUser -d $Db -Fc -f /tmp/of-transfer.dump } | Out-Null
Invoke-Native 'проверка дампа' { docker exec $Container pg_restore --list /tmp/of-transfer.dump } | Out-Null
Invoke-Native 'docker cp' { docker cp "${Container}:/tmp/of-transfer.dump" (Join-Path $out 'db.dump') } | Out-Null
docker exec $Container rm -f /tmp/of-transfer.dump | Out-Null

Write-Host '→ 3. число строк по таблицам'
$sql = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'table-counts.sql'))
$counts = Invoke-Native 'подсчёт строк' { $sql | docker exec -i $Container psql -U $DbUser -d $Db -tA -F ' ' }
Write-Lf (Join-Path $out 'counts.txt') ($counts | Where-Object { $_ -ne '' })

Write-Host '→ 4. секреты и личные файлы'
$envSrc = Join-Path $repo '.env.local'
if (-not (Test-Path $envSrc)) { throw 'нет .env.local — без MARKETPLACE_SECRET_KEY и INBOX_SECRET_KEY перенос бессмыслен' }
Copy-Item $envSrc (Join-Path $out 'env.local')
$server = Join-Path $repo 'SERVER.local.md'
if (Test-Path $server) { Copy-Item $server (Join-Path $out 'SERVER.local.md') }
$private = Join-Path $repo '.local\private'
if (Test-Path (Join-Path $private '.git')) {
  # С 2026-11-22 бизнес-файлы живут в приватном репозитории open-finance-private:
  # на Mac его клонируют, а копия .git отсюда затёрла бы тот клон.
  Write-Host '  .local\private — git-репозиторий, на Mac клонируется отдельно; в пакет не кладу'
} elseif (Test-Path $private) {
  Copy-Item $private (Join-Path $out 'private') -Recurse
}

Write-Host '→ 5. sha256'
$lines = Get-ChildItem $out -Recurse -File | Sort-Object FullName | ForEach-Object {
  $rel = $_.FullName.Substring($out.Length + 1).Replace('\', '/')
  '{0}  {1}' -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(), $rel
}
Write-Lf (Join-Path $out 'MANIFEST.sha256') $lines

$bytes = (Get-ChildItem $out -Recurse -File | Measure-Object Length -Sum).Sum
$gb = [math]::Round($bytes / 1GB, 2)
Write-Host ("✓ пакет {0} ({1} МБ)" -f $out, [math]::Round($bytes / 1MB, 1))

# Правило владельца: всё вне git больше 200 МБ — в манифест уборки.
if ($bytes -gt 200MB) {
  $manifest = Join-Path $repo '.local\cleanup-manifest.jsonl'
  $entry = '{{"path":"{0}","gb":{1},"task":"перенос на Mac","created":"{2}","keep":"delete-after-task","why":"пакет переноса с секретами; удалить после проверки на Mac"}}' -f ($out.Replace('\', '\\')), $gb, (Get-Date -Format 'yyyy-MM-dd')
  Add-Content -Path $manifest -Value $entry -Encoding UTF8
}

if ($MacHost -ne '') {
  Write-Host "→ 6. отправка на $MacHost"
  Invoke-Native 'ssh mkdir' { ssh $MacHost 'mkdir -p ~/of-transfer && chmod 700 ~/of-transfer' } | Out-Null
  Invoke-Native 'scp' { scp -r -q $out "${MacHost}:of-transfer/" } | Out-Null
  Write-Host "✓ на Mac: ~/of-transfer/$stamp"
  Write-Host "  дальше: ssh $MacHost 'bash ~/srv/open-finance/deploy/macos/import-on-mac.sh ~/of-transfer/$stamp --replace-empty-prod'"
} else {
  Write-Host '  отправить: тот же скрипт с -MacHost firay@of-server.local'
}
Write-Host '  в пакете секреты: удалить каталог после проверки на Mac.'
