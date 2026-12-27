# Keep this PC's Obelisk up to date with origin/main, and restart the core when server code changes.
#
#   .\scripts\auto-pull.ps1            one check (this is what the scheduled task runs every minute)
#   .\scripts\auto-pull.ps1 -Install   register the two scheduled tasks (run once, from a normal terminal)
#   .\scripts\auto-pull.ps1 -Uninstall remove them
#
# Tasks: 'Obelisk' runs the core (hybrid) at logon; 'Obelisk-AutoPull' runs this script every minute.
# It never touches a dirty working tree and only fast-forwards, so local edits are safe.
param(
  [switch]$Install,
  [switch]$Uninstall,
  [string]$Provider = 'hybrid'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$self = Join-Path $PSScriptRoot 'auto-pull.ps1'
$ps = 'powershell.exe'

if ($Uninstall) {
  foreach ($n in 'Obelisk', 'Obelisk-AutoPull') { Unregister-ScheduledTask -TaskName $n -Confirm:$false -ErrorAction SilentlyContinue }
  Write-Host 'Removed the Obelisk scheduled tasks.'
  exit 0
}

if ($Install) {
  $me = "$env:USERDOMAIN\$env:USERNAME"
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

  $runArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$repo\scripts\start.ps1`" -Provider $Provider -NoBrowser"
  Register-ScheduledTask -TaskName 'Obelisk' -Force -Settings $settings `
    -Action (New-ScheduledTaskAction -Execute $ps -Argument $runArgs -WorkingDirectory $repo) `
    -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $me) `
    -Principal (New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited) | Out-Null

  $pullArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$self`""
  $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName 'Obelisk-AutoPull' -Force -Settings $settings `
    -Action (New-ScheduledTaskAction -Execute $ps -Argument $pullArgs -WorkingDirectory $repo) `
    -Trigger $every `
    -Principal (New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited) | Out-Null

  Write-Host "Registered 'Obelisk' (at logon, provider $Provider) and 'Obelisk-AutoPull' (every minute)."
  Write-Host "Start the core now with:  Start-ScheduledTask -TaskName Obelisk"
  exit 0
}

# --- one check ---
Set-Location $repo
git fetch --quiet origin main
if ($LASTEXITCODE -ne 0) { exit 1 }
$old = (git rev-parse HEAD).Trim()
if ($old -eq (git rev-parse origin/main).Trim()) { exit 0 }
if (git status --porcelain) { exit 0 } # local changes: leave it alone
git pull --ff-only --quiet origin main
if ($LASTEXITCODE -ne 0) { exit 1 }

$changed = git diff --name-only $old HEAD
if ($changed -match '^(server/|package\.json)') {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*server/index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName 'Obelisk'
}
