# تركيب نسخة جديدة، أو الرجوع للنسخة اللي قبلها. كل نسخة بتتحفظ قبل ما تتبدّل، ومافيش حاجة بتتمسح.
#   manage.ps1 install                 يركّب النسخة اللي الملف ده جنبها
#   manage.ps1 rollback [-Version x]   يرجّع آخر نسخة محفوظة قبل الحالية، أو نسخة بعينها
param([ValidateSet('install','rollback')][string]$Action = 'rollback', [string]$Version, [string]$Config = (Join-Path $env:USERPROFILE '.config\opencode'), [switch]$Quiet)
$ErrorActionPreference = 'Stop'
$live = Join-Path $Config 'plugins\turn-review'; $store = Join-Path $Config 'turn-review-versions'
$parts = 'index.js','core.mjs','steps.mjs','gui','test','live-check.mjs','manage.ps1','rollback.cmd','package.json','README.md','LICENSE'
function Say($text) { if ($Quiet) { Write-Output $text } else { Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show($text, 'Turn Review', 'OK', 'Information', 'Button1', 'RightAlign, RtlReading') } }
function Get-PluginVersion($dir) { $f = Join-Path $dir 'package.json'; if (Test-Path -LiteralPath $f) { (Get-Content -LiteralPath $f -Raw -Encoding UTF8 | ConvertFrom-Json).version } }
function Save-Current {
  $v = Get-PluginVersion $live; if (-not $v) { return }
  $to = Join-Path $store $v; if (Test-Path -LiteralPath $to) { $to = Join-Path $store ('{0}_{1}' -f $v, (Get-Date -Format 'yyyyMMdd-HHmmss')) }
  Move-Item -LiteralPath $live -Destination $to
}
New-Item -ItemType Directory -Force -Path $store, (Split-Path $live) | Out-Null
$now = Get-PluginVersion $live
if ($Action -eq 'install') {
  $from = $PSScriptRoot; if ((Resolve-Path $from).Path -eq $live) { throw 'run install from the new copy, not from the installed one' }
} else {
  $saved = Get-ChildItem -LiteralPath $store -Directory | ForEach-Object { $v = Get-PluginVersion $_.FullName; if ($v) { [pscustomobject]@{ Path = $_.FullName; Version = $v; At = $_.LastWriteTime } } }
  $want = if ($Version) { $saved | Where-Object { $_.Version -eq $Version } } elseif ($now) { $saved | Where-Object { [version]$_.Version -lt [version]$now } } else { $saved }
  $from = ($want | Sort-Object { [version]$_.Version }, At | Select-Object -Last 1).Path
  if (-not $from) { Say 'مافيش نسخة أقدم محفوظة.'; exit 1 }
}
# النسخة الجديدة بتتجهز كاملة الأول، وبعدها بتتبدّل مرة واحدة
$next = Join-Path $store ('.next-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Path $next | Out-Null
foreach ($p in $parts) { $s = Join-Path $from $p; if (Test-Path -LiteralPath $s) { Copy-Item -LiteralPath $s -Destination $next -Recurse } }
if (-not (Get-PluginVersion $next)) { throw 'the copy is incomplete' }
Save-Current
Move-Item -LiteralPath $next -Destination $live
foreach ($p in 'manage.ps1','rollback.cmd') { $s = Join-Path $PSScriptRoot $p; $d = Join-Path $store $p; if ((Test-Path -LiteralPath $s) -and $s -ne $d) { Copy-Item -LiteralPath $s -Destination $d -Force } }
Say ("Turn Review {0}`n`nافتح OpenCode ولو سألك دوس Enable." -f (Get-PluginVersion $live))
