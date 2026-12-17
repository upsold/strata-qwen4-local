#Requires -Version 5.1
$ErrorActionPreference = 'SilentlyContinue'

Write-Host "Stopping Strata and removing scheduled task..."
try { Invoke-RestMethod -Uri 'http://127.0.0.1:8080/_sleep' -Method Post -TimeoutSec 5 | Out-Null } catch {}

$taskName = 'StrataAutoSleepProxy'
Stop-ScheduledTask -TaskName $taskName
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -match 'strata-proxy\.mjs' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

Write-Host "[OK] Removed '$taskName' and stopped strata-proxy."
