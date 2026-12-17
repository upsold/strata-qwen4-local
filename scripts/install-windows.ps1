#Requires -Version 5.1
param(
    [switch]$SkipWslConfig,
    [switch]$SkipOpenCode,
    [switch]$SkipTask,
    [string]$WslDistro = 'Ubuntu'
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot

Write-Host "=== Strata Qwen4-35B-A3B Windows Setup ==="

# 1. Verify Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Node.js not found in PATH. Install Node.js LTS (https://nodejs.org) and re-run."
}
Write-Host "[OK] Node.js: $($nodeCmd.Source) ($(& node -v))"

# 2. Configure .wslconfig for 32 GB+ hosts
if (-not $SkipWslConfig) {
    $wslConfigPath = Join-Path $env:USERPROFILE '.wslconfig'
    $totalRamGb = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
    $wslRamGb = if ($totalRamGb -ge 60) { 48 } elseif ($totalRamGb -ge 28) { 24 } else { [math]::Max(12, [math]::Floor($totalRamGb * 0.7)) }
    $cpuCount = [Environment]::ProcessorCount

    if (Test-Path $wslConfigPath) {
        $backup = "$wslConfigPath.bak.$(Get-Date -Format 'yyyyMMddHHmmss')"
        Copy-Item $wslConfigPath $backup
        Write-Host "[INFO] Backed up existing .wslconfig to $backup"
    }

    $wslCfg = @"
[wsl2]
# Reserve enough RAM for Qwen4-35B-A3B PLE / spilled experts + KV cache
memory=${wslRamGb}GB
processors=${cpuCount}
swap=8GB
"@
    Set-Content -Path $wslConfigPath -Value $wslCfg -Encoding UTF8
    Write-Host "[OK] Wrote $wslConfigPath (memory=${wslRamGb}GB, processors=${cpuCount}, host RAM=${totalRamGb}GB)"
    Write-Host "     Run 'wsl --shutdown' once to apply the new RAM limit."
}

# 3. Install OpenCode / T3 Code provider config
if (-not $SkipOpenCode) {
    $ocDir = Join-Path $env:USERPROFILE '.config\opencode'
    $ocPath = Join-Path $ocDir 'opencode.json'
    if (-not (Test-Path $ocDir)) { New-Item -ItemType Directory -Path $ocDir -Force | Out-Null }

    $examplePath = Join-Path $RepoRoot 'configs\opencode.example.json'
    if (-not (Test-Path $ocPath)) {
        Copy-Item $examplePath $ocPath
        Write-Host "[OK] Wrote $ocPath"
    } else {
        Write-Host "[INFO] $ocPath already exists — merge the 'strata' block from configs\opencode.example.json manually."
    }
}

# 4. Register background auto-start Scheduled Task (hidden via wscript.exe)
if (-not $SkipTask) {
    $vbsPath = Join-Path $RepoRoot 'strata-proxy-hidden.vbs'
    $taskName = 'StrataAutoSleepProxy'
    $action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument "//B //Nologo `"$vbsPath`""
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 99 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -MultipleInstances IgnoreNew

    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Write-Host "[OK] Registered Scheduled Task '$taskName' -> $vbsPath"

    Start-ScheduledTask -TaskName $taskName
    Start-Sleep -Seconds 2
    try {
        $status = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/_status' -TimeoutSec 3
        Write-Host "[OK] Proxy responding at http://127.0.0.1:8080/_status (state=$($status.state))"
    } catch {
        Write-Warning "Proxy task started but http://127.0.0.1:8080/_status did not answer yet. Check strata-proxy.log."
    }
}

Write-Host ""
Write-Host "Next step (run once inside WSL2 Ubuntu):"
Write-Host "  wsl -d $WslDistro -- bash `"$(($RepoRoot -replace '^([A-Za-z]):', { '/mnt/' + $_.Groups[1].Value.ToLower() }) -replace '\\', '/')/scripts/setup-wsl.sh`""
