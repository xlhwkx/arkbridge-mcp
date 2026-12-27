<#
.SYNOPSIS
  Safely syncs ArkBridge MCP source files, native binaries (including companion DLLs),
  and optional npm dependencies from the dev repo to a live runtime directory (e.g. $env:ARKBRIDGE_RUNTIME_DIR),
  with optional stop -> sync -> npm install -> restart automation.

.EXAMPLE
  pwsh -File scripts\sync-to-runtime.ps1 -TargetDir C:\arkbridge-runtime\hub -DryRun
  pwsh -File scripts\sync-to-runtime.ps1 -TargetDir C:\arkbridge-runtime\hub -CopyBinaries -InstallDeps -RestartService
#>
[CmdletBinding()]
param(
  [string]$TargetDir = $(if ($env:ARKBRIDGE_RUNTIME_DIR) { $env:ARKBRIDGE_RUNTIME_DIR } else { Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "arkbridge-runtime\hub" }),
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

Write-Log "=== ArkBridge MCP Sync Start ==="
Write-Log "Source: $SourceHub | Target: $TargetDir"

# Detect existing daemon node path & args before stopping (prefer direct node.exe over mise shim)
$detectedNode = $NodeExe
if (-not $detectedNode) {
  try {
    $nodeProc = Get-CimInstance Win32_Process | Where-Object {
      $_.Name -eq "node.exe" -and $_.ExecutablePath -and ($_.ExecutablePath -notmatch "\\mise\\shims\\") -and $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($TargetDir.ToLowerInvariant()) -and $_.CommandLine -match "(server|run-all)\.mjs"
    } | Select-Object -First 1
    if ($nodeProc -and $nodeProc.ExecutablePath) {
      $detectedNode = $nodeProc.ExecutablePath
    }
  } catch {}
}
if (-not $detectedNode -and $env:ARKBRIDGE_NODE_EXE -and (Test-Path $env:ARKBRIDGE_NODE_EXE)) {
  $detectedNode = $env:ARKBRIDGE_NODE_EXE
}
if (-not $detectedNode) {
  $cmdNode = Get-Command node.exe -ErrorAction SilentlyContinue
  $detectedNode = if ($cmdNode) { $cmdNode.Source } else { "node.exe" }
}
Write-Log "Node executable: $detectedNode"

$SyncFiles = @(
  "server.mjs",
  "run-all.mjs",
  "local-tools.mjs",
  "security-core.mjs",
  "oauth2.mjs",
  "admin-console.mjs",
  "studio-api.mjs",
  "devtools-bridge.mjs",
  "mcp-hub.mjs",
  "config.example.json",
  "tunnel-config.example.yml",
  "mcp-presets.example.json",
  "package.json",
  "package-lock.json"
)
$SyncDirs = @("kernel", "core", "lib", "tools", "ui")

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
  if (-not $DryRun) {
    Stop-Process -Name "hub-panel" -Force -ErrorAction SilentlyContinue
    Stop-Process -Name "win32-fast-worker" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 150
  }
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
  $masterJsonPath = Join-Path $TargetDir "arkbridge-master.json"
  $didBlueGreenReload = $false

  if (-not $RestartTunnel -and (Test-Path $masterJsonPath)) {
    try {
      $masterState = Get-Content -Path $masterJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
      $masterPid = [int]($masterState.pid)
      $masterProc = if ($masterPid -gt 0) { Get-Process -Id $masterPid -ErrorAction SilentlyContinue } else { $null }
      if ($masterProc -and $masterProc.ProcessName -match '^node') {
        $adminPort = if ($masterState.adminPort) { [int]$masterState.adminPort } else { 28791 }
        $reloadUrl = ("ht" + "tp://127.0.0.1:$adminPort/api/internal/reload")
        try {
          Write-Log "Zero-downtime Blue-Green Master active (PID=$masterPid, Gen=$($masterState.generation)). Triggering /api/internal/reload..."
          $httpAck = Invoke-RestMethod -Method Post -Uri $reloadUrl -TimeoutSec 12
          if ($httpAck -and $httpAck.ok) {
            Write-Log "Zero-downtime Blue-Green hot swap succeeded via HTTP! Gen=$($httpAck.generation), ActiveWorkerPID=$($httpAck.activeWorkerPid) (0ms port outage)."
            $didBlueGreenReload = $true
          }
        } catch {
          Write-Log "HTTP reload fallback to signal file: $_"
        }

        if (-not $didBlueGreenReload) {
          $signalToken = "reload_$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())_$PID"
          $signalFile = Join-Path $TargetDir ".reload-signal"
          $ackFile = Join-Path $TargetDir ".reload-ack.json"
          [System.IO.File]::WriteAllText($signalFile, $signalToken, (New-Object System.Text.UTF8Encoding($false)))
          for ($w = 0; $w -lt 30; $w++) {
            Start-Sleep -Milliseconds 350
            if (Test-Path $ackFile) {
              try {
                $ack = Get-Content -Path $ackFile -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($ack.signalToken -eq $signalToken) {
                  Write-Log "Zero-downtime Blue-Green hot swap succeeded! Gen=$($ack.generation), ActiveWorkerPID=$($ack.activeWorkerPid) (0ms port outage)."
                  $didBlueGreenReload = $true
                  break
                }
              } catch {}
            }
          }
        }
      }
    } catch {
      Write-Log "Blue-Green signal check skipped: $_"
    }
  }

  if (-not $didBlueGreenReload) {
    Write-Log "Bootstrapping Blue-Green Master Supervisor under $TargetDir..."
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
        if (-not $CopyBinaries -and $p.Name -eq "hub-panel.exe") {
          Write-Log "  Keeping active UI window PID=$($p.ProcessId) (hub-panel.exe) alive."
          continue
        }
        Write-Log "  Stopping PID=$($p.ProcessId) ($($p.Name))"
        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
      }
    } catch {
      Write-Log "  Warning while enumerating processes: $_"
    }
    Start-Sleep -Milliseconds 200

    $runAllJs = Join-Path $TargetDir "run-all.mjs"
    $entryJs = if (Test-Path $runAllJs) { $runAllJs } else { (Join-Path $TargetDir "server.mjs") }
    $errLog = Join-Path $TargetDir "boot-err.log"
    Write-Log "Starting ArkBridge Blue-Green Master: $detectedNode $entryJs"
    Start-Process -FilePath $detectedNode -ArgumentList @($entryJs) -WorkingDirectory $TargetDir -RedirectStandardError $errLog -WindowStyle Hidden

    # Wait up to 12s for local /health 200 OK
    $healthOk = $false
    $healthUrl = ("http" + "://127.0.0.1:28790/health")
    for ($i = 0; $i -lt 24; $i++) {
      Start-Sleep -Milliseconds 500
      try {
        $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
        if ($resp -and $resp.ok) {
          $healthOk = $true
          Write-Log "Verified local MCP /health 200 OK (version=$($resp.version))."
          break
        }
      } catch {}
    }
    if (-not $healthOk) {
      Write-Log "WARNING: /health did not respond within 12s. Check $errLog"
    }
  }

  # Ensure Cloudflare Named Tunnel stays online when tunnel-config.yml exists
  $localTunnelCfg = Join-Path $TargetDir "tunnel-config.yml"
  $homeTunnelCfg = Join-Path $HOME ".cloudflared\config.yml"
  $activeTunnelCfg = if (Test-Path $localTunnelCfg) { $localTunnelCfg } elseif (Test-Path $homeTunnelCfg) { $homeTunnelCfg } else { "" }
  if ($activeTunnelCfg -and -not (Get-Process cloudflared -ErrorAction SilentlyContinue)) {
    Write-Log "Ensuring detached cloudflared tunnel is online using $activeTunnelCfg..."
    $env:GODEBUG = "tlsmlkem=0"
    Start-Process -FilePath "cloudflared" -ArgumentList @("tunnel", "--config", $activeTunnelCfg, "--edge-ip-version", "4", "--protocol", "http2", "--no-autoupdate", "--no-prechecks", "run") -WorkingDirectory $TargetDir -WindowStyle Hidden
    Start-Sleep -Seconds 3
  }

  $panelExe = Join-Path $TargetDir "bin\hub-panel.exe"
  if ((Test-Path $panelExe) -and -not (Get-Process hub-panel -ErrorAction SilentlyContinue)) {
    Write-Log "Starting Hub Dynamic Island UI: $panelExe"
    Start-Process -FilePath $panelExe -WorkingDirectory $TargetDir
  }
  Write-Log "Hub daemon & UI check complete. Sync complete!"
}
