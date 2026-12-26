param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'verify', 'push', 'help')]
  [string]$Action = 'help',

  [Parameter(Position = 1)]
  [string]$BranchName = '',

  [string]$Title = '',
  [string]$Body = '',
  [switch]$NoPr,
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
  $electronCandidates = @(
    (Join-Path $repoRoot 'node_modules\electron\dist\electron.exe'),
    (Join-Path $repoRoot 'apps\desktop\node_modules\electron\dist\electron.exe')
  )
  $electronExe = $electronCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $electronExe) {
    throw "Neither node nor electron.exe was found."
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

function Resolve-GhCommand {
  $pluginGh = Join-Path $env:USERPROFILE '.gemini\config\plugins\github\skills\github\scripts\gh.cmd'
  if (Test-Path $pluginGh) { return $pluginGh }
  $cmd = Get-Command gh -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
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

function Get-BaseBaselineTempFile {
  param(
    [string[]]$GitRefs,
    [string]$FallbackFile,
    [string]$Prefix
  )
  $tmpBase = Join-Path ([System.IO.Path]::GetTempPath()) ("${Prefix}-" + [System.Guid]::NewGuid().ToString('N') + ".json")
  foreach ($ref in $GitRefs) {
    cmd /c "git show `"$ref`" > `"$tmpBase`" 2>nul"
    if ($LASTEXITCODE -eq 0 -and (Test-Path $tmpBase) -and (Get-Item $tmpBase).Length -gt 0) {
      Write-Host "Comparing against $ref"
      return $tmpBase
    }
  }
  Write-Host "No base baseline on origin/main; comparing against $FallbackFile"
  Copy-Item -Path $FallbackFile -Destination $tmpBase -Force
  return $tmpBase
}

function Invoke-Verify {
  Write-Host '==> Step 1/5: Syntax & JSON checks (Desktop + iOS + Packages + Root)' -ForegroundColor Cyan
  $c1 = Invoke-RepoNode @('apps/desktop/scripts/check.cjs')
  if ($c1 -ne 0) { exit $c1 }
  $c1b = Invoke-RepoNode @('apps/ios/scripts/check.mjs')
  if ($c1b -ne 0) { exit $c1b }
  $c1c = Invoke-RepoNode @('scripts/check-packages.mjs')
  if ($c1c -ne 0) { exit $c1c }

  Write-Host '==> Step 2/5: Verify shared core sync (scripts/sync-shared.mjs --check)' -ForegroundColor Cyan
  $c1d = Invoke-RepoNode @('scripts/sync-shared.mjs', '--check')
  if ($c1d -ne 0) { exit $c1d }

  Write-Host '==> Step 3/5: Repo hygiene & secret scan (scripts/ci-hygiene.mjs)' -ForegroundColor Cyan
  $c2 = Invoke-RepoNode @('scripts/ci-hygiene.mjs')
  if ($c2 -ne 0) { exit $c2 }

  Write-Host '==> Step 4/5: Desktop strict zero-regression eval' -ForegroundColor Cyan
  $tmpDesktop = Get-BaseBaselineTempFile -GitRefs @('origin/main:apps/desktop/eval/baseline.json', 'origin/main:eval/baseline.json') -FallbackFile 'apps/desktop/eval/baseline.json' -Prefix 'polyglot-desktop-base'
  try {
    $c3 = Invoke-RepoNode @('apps/desktop/eval/run-eval.cjs', '--strict', '--baseline', $tmpDesktop, '--verify-pr-baseline', 'apps/desktop/eval/baseline.json')
    if ($c3 -ne 0) { exit $c3 }
  } finally {
    if (Test-Path $tmpDesktop) { Remove-Item $tmpDesktop -Force -ErrorAction SilentlyContinue }
  }

  Write-Host '==> Step 5/5: iOS strict zero-regression eval' -ForegroundColor Cyan
  $tmpIos = Get-BaseBaselineTempFile -GitRefs @('origin/main:apps/ios/eval/baseline.json') -FallbackFile 'apps/ios/eval/baseline.json' -Prefix 'polyglot-ios-base'
  try {
    $c4 = Invoke-RepoNode @('apps/ios/eval/run-eval.mjs', '--strict', '--baseline', $tmpIos, '--verify-pr-baseline', 'apps/ios/eval/baseline.json')
    if ($c4 -ne 0) { exit $c4 }
  } finally {
    if (Test-Path $tmpIos) { Remove-Item $tmpIos -Force -ErrorAction SilentlyContinue }
  }

  Write-Host 'All monorepo PR verification checks PASSED.' -ForegroundColor Green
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

    Write-Host ''
    Write-Host "Branch '$current' pushed to origin." -ForegroundColor Green

    $openedPrUrl = $null
    if (-not $NoPr) {
      $ghCmd = Resolve-GhCommand
      if ($ghCmd) {
        $existingUrl = (& $ghCmd pr view $current --json url --jq .url 2>$null)
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($existingUrl)) {
          $openedPrUrl = $existingUrl.Trim()
          Write-Host "Pull Request already open: $openedPrUrl" -ForegroundColor Yellow
        } else {
          if (-not [string]::IsNullOrWhiteSpace($Title)) {
            $prBody = if (-not [string]::IsNullOrWhiteSpace($Body)) { $Body } else { "Automated PR for ``$current``." }
            $created = (& $ghCmd pr create --base main --head $current --title $Title --body $prBody 2>&1)
          } else {
            $created = (& $ghCmd pr create --base main --head $current --fill 2>&1)
          }
          if ($LASTEXITCODE -eq 0) {
            $openedPrUrl = ($created | Select-Object -Last 1).ToString().Trim()
            Write-Host "Opened Pull Request: $openedPrUrl" -ForegroundColor Green
          } else {
            Write-Host "Could not auto-create PR via gh ($($created -join ' '))." -ForegroundColor DarkYellow
          }
        }
      }
    }

    if (-not $openedPrUrl) {
      $prUrl = Get-GitHubCompareUrl -Branch $current
      if ($prUrl) {
        Write-Host "Open Pull Request: $prUrl" -ForegroundColor Yellow
      } else {
        Write-Host "Open a Pull Request on your remote targeting 'main' for branch '${current}'." -ForegroundColor Yellow
      }
    }
  }

  default {
    Write-Host 'Polyglot Live Monorepo PR Workflow Helper'
    Write-Host '  start <branch-name>                          Create a new feature branch from up-to-date main'
    Write-Host '  verify                                       Run checks, hygiene, and Desktop + iOS strict evals'
    Write-Host '  push [-SkipVerify] [-NoPr] [-Title] [-Body]  Push branch and auto-open PR via gh (or print URL)'
  }
}
