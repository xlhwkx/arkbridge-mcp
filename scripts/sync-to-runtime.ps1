<#
.SYNOPSIS
  Safely syncs gemini-local-master-hub source files (and optional native binaries)
  from the development repository to a live runtime directory (e.g. D:\gemini-hub\hub).

.DESCRIPTION
  Preserves runtime secrets and state:
    config.json, audit.jsonl, tasks/, checkpoints/, tmp_captures/, node_modules/, *.db, *.sqlite*
  Does NOT force-kill running processes unless -ForceStopLockedBinaries is explicitly passed.

.EXAMPLE
  pwsh -File scripts\sync-to-runtime.ps1 -TargetDir D:\gemini-hub\hub -DryRun
  pwsh -File scripts\sync-to-runtime.ps1 -TargetDir D:\gemini-hub\hub -BuildNative -CopyBinaries
#>
[CmdletBinding()]
param(
  [string]$TargetDir = "D:\gemini-hub\hub",
  [switch]$BuildNative,
  [switch]$CopyBinaries,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$SourceHub = Join-Path $RepoRoot "hub"

if (-not (Test-Path $SourceHub)) {
  throw "Source hub directory not found: $SourceHub"
}
if (-not (Test-Path $TargetDir)) {
  if ($DryRun) {
    Write-Host "[DRY-RUN] Would create target directory: $TargetDir" -ForegroundColor Yellow
  } else {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
  }
}

Write-Host "=== Gemini Local Master Hub Sync ===" -ForegroundColor Cyan
Write-Host "Source : $SourceHub"
Write-Host "Target : $TargetDir"
if ($DryRun) { Write-Host "Mode   : DRY RUN (no files modified)" -ForegroundColor Yellow }

$SyncFiles = @(
  "server.mjs",
  "run-all.mjs",
  "local-tools.mjs",
  "security-core.mjs",
  "oauth2.mjs",
  "admin-console.mjs",
  "devtools-bridge.mjs",
  "mcp-hub.mjs",
  "win32-desktop.ps1",
  "config.example.json",
  "mcp-presets.example.json",
  "package.json",
  "package-lock.json"
)

$SyncDirs = @("core", "lib", "tools", "ui")

foreach ($file in $SyncFiles) {
  $src = Join-Path $SourceHub $file
  $dst = Join-Path $TargetDir $file
  if (Test-Path $src) {
    if ($DryRun) {
      Write-Host "  [FILE] $file"
    } else {
      Copy-Item -Path $src -Destination $dst -Force
      Write-Host "  [OK]   $file" -ForegroundColor Green
    }
  }
}

foreach ($dir in $SyncDirs) {
  $srcDir = Join-Path $SourceHub $dir
  $dstDir = Join-Path $TargetDir $dir
  if (Test-Path $srcDir) {
    if ($DryRun) {
      Write-Host "  [DIR]  $dir/ (robocopy /MIR excluding __pycache__)"
    } else {
      $null = robocopy $srcDir $dstDir /MIR /XD "__pycache__" /XF "*.pyc" /NFL /NDL /NJH /NJS /NC /NS
      if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed for $dir with exit code $LASTEXITCODE"
      }
      Write-Host "  [OK]   $dir/" -ForegroundColor Green
    }
  }
}

if ($BuildNative) {
  Write-Host "`nBuilding native C# projects (Release)..." -ForegroundColor Cyan
  $nativeProjects = @(
    (Join-Path $SourceHub "native\win32-fast-worker\Win32FastWorker.csproj"),
    (Join-Path $SourceHub "native\hub-panel\HubPanel.csproj")
  )
  foreach ($proj in $nativeProjects) {
    if (-not (Test-Path $proj)) { continue }
    if ($DryRun) {
      Write-Host "  [BUILD] dotnet build -c Release $proj"
    } else {
      & dotnet build $proj -c Release --nologo
      if ($LASTEXITCODE -ne 0) {
        throw "dotnet build failed for $proj (exit $LASTEXITCODE)"
      }
    }
  }
}

if ($CopyBinaries) {
  $targetBin = Join-Path $TargetDir "bin"
  $binaries = @(
    @{ Name = "win32-fast-worker.exe"; Src = Join-Path $SourceHub "native\win32-fast-worker\bin\Release\net10.0-windows\win-x64\win32-fast-worker.exe"; Fallback = Join-Path $SourceHub "native\win32-fast-worker\bin\Release\net10.0-windows\win32-fast-worker.exe" },
    @{ Name = "hub-panel.exe"; Src = Join-Path $SourceHub "native\hub-panel\bin\Release\net10.0-windows\win-x64\hub-panel.exe"; Fallback = Join-Path $SourceHub "native\hub-panel\bin\Release\net10.0-windows\hub-panel.exe" }
  )
  if (-not $DryRun -and -not (Test-Path $targetBin)) {
    New-Item -ItemType Directory -Path $targetBin -Force | Out-Null
  }
  foreach ($b in $binaries) {
    $srcPath = if (Test-Path $b.Src) { $b.Src } elseif (Test-Path $b.Fallback) { $b.Fallback } else { $null }
    if (-not $srcPath) {
      Write-Warning "Built binary not found for $($b.Name); run with -BuildNative first."
      continue
    }
    $dstPath = Join-Path $targetBin $b.Name
    if ($DryRun) {
      Write-Host "  [BIN]  $($b.Name) <- $srcPath"
    } else {
      try {
        Copy-Item -Path $srcPath -Destination $dstPath -Force
        Write-Host "  [OK]   bin\$($b.Name)" -ForegroundColor Green
      } catch {
        Write-Warning "Could not overwrite $dstPath (likely running). Stop the hub service first, then re-run."
      }
    }
  }
}

Write-Host "`nDone. Preserved runtime files (config.json, audit.jsonl, tasks/, checkpoints/, node_modules/)." -ForegroundColor Cyan
Write-Host "If the hub service is running, restart it to load the updated files."
