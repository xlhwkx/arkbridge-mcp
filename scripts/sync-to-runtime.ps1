<#
.SYNOPSIS
  Safely syncs gemini-local-master-hub source files, native binaries (including companion DLLs),
  and optional npm dependencies from the dev repo to a live runtime directory (e.g. D:\gemini-hub\hub),
  with optional stop -> sync -> npm install -> restart automation.

.EXAMPLE
  pwsh -File scripts\sync-to-runtime.ps1 -TargetDir D:\gemini-hub\hub -DryRun
  pwsh -File scripts\sync-to-runtime.ps1 -TargetDir D:\gemini-hub\hub -CopyBinaries -InstallDeps -RestartService
#>
[CmdletBinding()]
param(
  [string]$TargetDir = "D:\gemini-hub\hub",
  [switch]$BuildNative,
  [switch]$CopyBinaries,
  [switch]$InstallDeps,
  [switch]$RestartService,
  [switch]$RestartTunnel,
  [int]$DelaySec = 0,
  [string]$NodeExe = "",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$SourceHub = Join-Path $RepoRoot "hub"
$LogFile = Join-Path $TargetDir "sync-deploy.log"

function Write-Log([string]$msg) {
  $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
  $line = "[$ts] $msg"
  Write-Host $line
  if (-not $DryRun -and (Test-Path $TargetDir)) {
    try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch {}
  }
}

if ($DelaySec -gt 0 -and -not $DryRun) {
  Start-Sleep -Seconds $DelaySec
}

if (-not (Test-Path $SourceHub)) {
  throw "Source hub directory not found: $SourceHub"
}
if (-not (Test-Path $TargetDir)) {
  if ($DryRun) {
    Write-Host "[DRY-RUN] Would create target directory: $TargetDir"
  } else {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
  }
}

Write-Log "=== Gemini Local Master Hub Sync Start ==="
Write-Log "Source: $SourceHub | Target: $TargetDir"

# Detect existing daemon node path & args before stopping
$detectedNode = $NodeExe
if (-not $detectedNode) {
  try {
    $nodeProc = Get-CimInstance Win32_Process | Where-Object {
      $_.Name -eq "node.exe" -and $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($TargetDir.ToLowerInvariant()) -and $_.CommandLine -match "server\.mjs"
    } | Select-Object -First 1
    if ($nodeProc -and $nodeProc.ExecutablePath) {
      $detectedNode = $nodeProc.ExecutablePath
    }
  } catch {}
}
if (-not $detectedNode) {
  $cmdNode = Get-Command node.exe -ErrorAction SilentlyContinue
  $detectedNode = if ($cmdNode) { $cmdNode.Source } else { "node.exe" }
}
Write-Log "Node executable: $detectedNode"

if ($RestartService -and -not $DryRun) {
  Write-Log "Stopping running processes under $TargetDir..."
  $targetLow = $TargetDir.ToLowerInvariant()
  try {
    $procs = Get-CimInstance Win32_Process | Where-Object {
      $_.ProcessId -ne $PID -and (
        ($_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($targetLow)) -or
        ($_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().Contains($targetLow))
      )
    }
    foreach ($p in $procs) {
      if (-not $RestartTunnel -and $p.Name -eq "cloudflared.exe") {
        Write-Log "  Keeping active tunnel PID=$($p.ProcessId) (cloudflared.exe) alive for zero-downtime hot swap (pass -RestartTunnel to recycle)."
        continue
      }
      Write-Log "  Stopping PID=$($p.ProcessId) ($($p.Name))"
      try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
  } catch {
    Write-Log "  Warning while enumerating processes: $_"
  }
  Start-Sleep -Milliseconds 1500
}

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
    }
  }
}
Write-Log "Synced top-level files."

foreach ($dir in $SyncDirs) {
  $srcDir = Join-Path $SourceHub $dir
  $dstDir = Join-Path $TargetDir $dir
  if (Test-Path $srcDir) {
    if ($DryRun) {
      Write-Host "  [DIR]  $dir/"
    } else {
      $null = robocopy $srcDir $dstDir /MIR /XD "__pycache__" /XF "*.pyc" /NFL /NDL /NJH /NJS /NC /NS
      if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed for $dir with exit code $LASTEXITCODE"
      }
    }
  }
}
Write-Log "Synced core/, lib/, tools/, ui/."

$srcPlugins = Join-Path $SourceHub "plugins"
$dstPlugins = Join-Path $TargetDir "plugins"
if (Test-Path $srcPlugins) {
  if ($DryRun) {
    Write-Host "  [DIR]  plugins/ (additive, preserves user *.plugin.mjs)"
  } else {
    $null = robocopy $srcPlugins $dstPlugins /E /NFL /NDL /NJH /NJS /NC /NS
    if ($LASTEXITCODE -ge 8) {
      throw "robocopy failed for plugins with exit code $LASTEXITCODE"
    }
  }
}

if ($BuildNative) {
  Write-Log "Building native C# projects..."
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
      if ($LASTEXITCODE -ne 0) { throw "dotnet build failed for $proj" }
    }
  }
}

if ($CopyBinaries) {
  $targetBin = Join-Path $TargetDir "bin"
  if (-not $DryRun -and -not (Test-Path $targetBin)) {
    New-Item -ItemType Directory -Path $targetBin -Force | Out-Null
  }
  $workerOut = Join-Path $SourceHub "native\win32-fast-worker\bin\Release\net10.0-windows10.0.19041.0\win-x64"
  if (Test-Path $workerOut) {
    if ($DryRun) {
      Write-Host "  [BIN]  win32-fast-worker.exe + companion DLLs <- $workerOut"
    } else {
      Get-ChildItem -Path $workerOut -File | Where-Object { $_.Extension -in ".exe", ".dll", ".json" } | ForEach-Object {
        Copy-Item -Path $_.FullName -Destination (Join-Path $targetBin $_.Name) -Force
      }
      Write-Log "Copied win32-fast-worker.exe + companion DLLs (including FlaUI.UIA3)."
    }
  }
  $panelOut = Join-Path $SourceHub "native\hub-panel\bin\Release\net10.0-windows"
  if (Test-Path (Join-Path $panelOut "hub-panel.exe")) {
    if ($DryRun) {
      Write-Host "  [BIN]  hub-panel.exe + companion DLLs <- $panelOut"
    } else {
      Get-ChildItem -Path $panelOut -File | Where-Object { $_.Extension -in ".exe", ".dll", ".json" } | ForEach-Object {
        Copy-Item -Path $_.FullName -Destination (Join-Path $targetBin $_.Name) -Force
      }
      Write-Log "Copied hub-panel.exe + companion DLLs."
    }
  }
}

if ($InstallDeps -and -not $DryRun) {
  Write-Log "Installing/updating npm dependencies (--omit=dev) in $TargetDir..."
  Push-Location $TargetDir
  try {
    & npm install --omit=dev --no-audit --no-fund 2>&1 | ForEach-Object { Write-Log "  [npm] $_" }
  } finally {
    Pop-Location
  }
}

if ($RestartService -and -not $DryRun) {
  $serverJs = Join-Path $TargetDir "server.mjs"
  $daemonLog = Join-Path $TargetDir "hub-daemon.log"
  Write-Log "Starting Hub daemon: $detectedNode $serverJs --with-tunnel --log-file=$daemonLog"
  Start-Process -FilePath $detectedNode -ArgumentList @($serverJs, "--with-tunnel", "--log-file=$daemonLog") -WorkingDirectory $TargetDir -WindowStyle Hidden
  Start-Sleep -Seconds 2

  $panelExe = Join-Path $TargetDir "bin\hub-panel.exe"
  if (Test-Path $panelExe) {
    Write-Log "Starting Hub Dynamic Island UI: $panelExe"
    Start-Process -FilePath $panelExe -WorkingDirectory $TargetDir
  }
  Write-Log "Hub daemon & UI launch commands dispatched. Sync complete!"
}
