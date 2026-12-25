param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$EvalArgs
)

$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent $PSScriptRoot
$monoRoot = Split-Path -Parent (Split-Path -Parent $appRoot)
$scriptPath = Join-Path $appRoot 'eval\run-eval.mjs'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  & $nodeCmd.Source $scriptPath @EvalArgs
  exit $LASTEXITCODE
}

$electronCandidates = @(
  (Join-Path $appRoot 'node_modules\electron\dist\electron.exe'),
  (Join-Path $monoRoot 'node_modules\electron\dist\electron.exe'),
  (Join-Path $monoRoot 'apps\desktop\node_modules\electron\dist\electron.exe')
)
$electronExe = $electronCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $electronExe) {
  Write-Error "Neither node nor electron.exe was found."
  exit 1
}

$env:ELECTRON_RUN_AS_NODE = '1'
$argStr = ($EvalArgs | ForEach-Object {
  if ($_ -match '\s') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
}) -join ' '
$output = cmd /c "`"$electronExe`" `"$scriptPath`" $argStr 2>&1"
$exitCode = $LASTEXITCODE
foreach ($line in $output) { Write-Output $line }
exit $exitCode
