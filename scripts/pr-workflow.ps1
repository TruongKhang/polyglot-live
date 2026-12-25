param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'verify', 'push', 'help')]
  [string]$Action = 'help',

  [Parameter(Position = 1)]
  [string]$BranchName = '',

  [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

function Invoke-RepoNode {
  param([string[]]$NodeArgs)
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd) {
    & $nodeCmd.Source @NodeArgs
    return [int]$LASTEXITCODE
  }
  $electronExe = Join-Path $repoRoot 'node_modules\electron\dist\electron.exe'
  if (-not (Test-Path $electronExe)) {
    throw "Neither node nor local electron.exe was found."
  }
  $env:ELECTRON_RUN_AS_NODE = '1'
  $argStr = ($NodeArgs | ForEach-Object {
    if ($_ -match '\s') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
  }) -join ' '
  $output = cmd /c "`"$electronExe`" $argStr 2>&1"
  $code = $LASTEXITCODE
  foreach ($line in $output) { Write-Host $line }
  return [int]$code
}

function Get-GitHubCompareUrl {
  param([string]$Branch)
  $remote = (git remote get-url origin 2>$null)
  if (-not $remote) { return $null }
  $remote = $remote.Trim()
  if ($remote -match '^git@github\.com:([^/]+)/(.+?)(?:\.git)?$') {
    return "https://github.com/$($Matches[1])/$($Matches[2])/compare/main...${Branch}?expand=1"
  }
  if ($remote -match '^https?://github\.com/([^/]+)/(.+?)(?:\.git)?$') {
    return "https://github.com/$($Matches[1])/$($Matches[2])/compare/main...${Branch}?expand=1"
  }
  return $null
}

function Invoke-Verify {
  Write-Host '==> Step 1/3: Syntax checks (scripts/check.cjs)' -ForegroundColor Cyan
  $c1 = Invoke-RepoNode @('scripts/check.cjs')
  if ($c1 -ne 0) { exit $c1 }

  Write-Host '==> Step 2/3: Repo hygiene & secret scan (scripts/ci-hygiene.cjs)' -ForegroundColor Cyan
  $c2 = Invoke-RepoNode @('scripts/ci-hygiene.cjs')
  if ($c2 -ne 0) { exit $c2 }

  Write-Host '==> Step 3/3: Strict zero-regression eval vs origin/main baseline' -ForegroundColor Cyan
  $tmpBase = Join-Path ([System.IO.Path]::GetTempPath()) ("polyglot-desktop-main-baseline-" + [System.Guid]::NewGuid().ToString('N') + ".json")
  try {
    cmd /c "git show origin/main:eval/baseline.json > `"$tmpBase`" 2>nul"
    if ($LASTEXITCODE -eq 0 -and (Test-Path $tmpBase) -and (Get-Item $tmpBase).Length -gt 0) {
      Write-Host "Comparing against origin/main:eval/baseline.json"
    } else {
      Write-Host "origin/main:eval/baseline.json not found locally; comparing against eval/baseline.json"
      Copy-Item -Path 'eval/baseline.json' -Destination $tmpBase -Force
    }
    $c3 = Invoke-RepoNode @('eval/run-eval.cjs', '--strict', '--baseline', $tmpBase, '--verify-pr-baseline', 'eval/baseline.json')
    if ($c3 -ne 0) { exit $c3 }
  } finally {
    if (Test-Path $tmpBase) { Remove-Item $tmpBase -Force -ErrorAction SilentlyContinue }
  }
  Write-Host 'All local PR verification checks PASSED.' -ForegroundColor Green
}

switch ($Action) {
  'start' {
    if ([string]::IsNullOrWhiteSpace($BranchName)) {
      Write-Error 'Usage: .\scripts\pr-workflow.ps1 start <branch-name> (e.g. feat/my-change)'
      exit 1
    }
    $dirty = git status --porcelain
    if ($dirty) {
      Write-Error 'Working tree is not clean. Commit or stash changes before starting a new branch.'
      exit 1
    }
    $hasOrigin = (git remote 2>$null) -contains 'origin'
    if ($hasOrigin) {
      git fetch origin
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    git checkout main
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($hasOrigin) {
      git pull --ff-only origin main
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    git checkout -b $BranchName
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Write-Host "Created and switched to branch '$BranchName' from main." -ForegroundColor Green
  }

  'verify' {
    Invoke-Verify
  }

  'push' {
    $current = (git rev-parse --abbrev-ref HEAD).Trim()
    if ($current -eq 'main' -or $current -eq 'master' -or [string]::IsNullOrWhiteSpace($current)) {
      Write-Error "Refusing to push directly from '$current'. Create a feature branch first."
      exit 1
    }
    $hasOrigin = (git remote 2>$null) -contains 'origin'
    if (-not $hasOrigin) {
      Write-Error "No 'origin' remote is configured yet. Run: git remote add origin <repo-url>"
      exit 1
    }
    if (-not $SkipVerify) {
      Invoke-Verify
    }
    git push -u origin $current
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $prUrl = Get-GitHubCompareUrl -Branch $current
    Write-Host ''
    Write-Host "Branch '$current' pushed to origin." -ForegroundColor Green
    if ($prUrl) {
      Write-Host "Open Pull Request: $prUrl" -ForegroundColor Yellow
    } else {
      Write-Host "Open a Pull Request on your remote targeting 'main' for branch '${current}'." -ForegroundColor Yellow
    }
  }

  default {
    Write-Host 'Polyglot Live Desktop PR Workflow Helper'
    Write-Host '  start <branch-name>  Create a new feature branch from up-to-date main'
    Write-Host '  verify               Run check.cjs, ci-hygiene.cjs, and strict eval vs origin/main'
    Write-Host '  push [-SkipVerify]   Push current feature branch and print the GitHub PR creation URL'
  }
}
