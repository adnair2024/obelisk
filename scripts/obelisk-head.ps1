# obelisk-head.ps1: the Windows version of obelisk-head.sh. Windows PowerShell 5.1 or PowerShell 7.
#
#   head  mode: this PC is only a screen. Opens the HUD from your core (over the tailnet) in its own window.
#   local mode: this PC runs the core itself (Node 22.13+; `claude` or a local model server), then opens localhost.
#
# Run it with:  powershell -ExecutionPolicy Bypass -File scripts\obelisk-head.ps1 <command>
#   setup | start [head|local] | stop | mode head|local | status | install | uninstall
#
# The token is stored encrypted with Windows DPAPI (only your Windows user can read it) in
# %APPDATA%\obelisk-head. It reaches the browser in the URL hash on launch; the page removes it at once.
# Set OBELISK_DRY_RUN=1 to print the system-changing commands instead of running them.
param([Parameter(Position = 0)][string]$Command = 'help', [Parameter(Position = 1)][string]$Arg = '')
$ErrorActionPreference = 'Stop'

$ConfDir = if ($env:OBELISK_HEAD_DIR) { $env:OBELISK_HEAD_DIR } else { Join-Path $env:APPDATA 'obelisk-head' }
$ConfFile = Join-Path $ConfDir 'config.json'
$Self = $MyInvocation.MyCommand.Path
$Repo = Split-Path -Parent (Split-Path -Parent $Self)
$Port = if ($env:OBELISK_PORT) { $env:OBELISK_PORT } else { '8787' }
$TaskName = 'ObeliskHead'
$Dry = [bool]$env:OBELISK_DRY_RUN

$Cfg = [ordered]@{ MODE = 'head'; REMOTE_URL = ''; BROWSER_APP = ''; PROVIDER = 'claude'; FULLSCREEN = 'yes'; PROJECTS_ROOT = ''; LOCAL_URL = ''; LOCAL_MODEL = '' }

function Say($m) { Write-Host $m }
function Die($m) { Write-Host "error: $m" -ForegroundColor Red; exit 1 }
function Run([scriptblock]$b, [string]$what) { if ($Dry) { Say "[dry-run] $what" } else { & $b } }

# ---- config (JSON, parsed; only known keys are read) ----
function Load-Conf {
  if (-not (Test-Path $ConfFile)) { return }
  $j = Get-Content $ConfFile -Raw | ConvertFrom-Json
  foreach ($k in @($Cfg.Keys)) { if ($null -ne $j.$k) { $Cfg[$k] = [string]$j.$k } }
}
function Save-Conf { New-Item -ItemType Directory -Force -Path $ConfDir | Out-Null; $Cfg | ConvertTo-Json | Set-Content -Path $ConfFile -Encoding UTF8 }

# ---- secrets: DPAPI via ConvertFrom-SecureString (no key = bound to this Windows user) ----
function Secret-Set($name, $value) {
  New-Item -ItemType Directory -Force -Path $ConfDir | Out-Null
  ConvertTo-SecureString $value -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Path (Join-Path $ConfDir "secret-$name") -Encoding ASCII
}
function Secret-Get($name) {
  $f = Join-Path $ConfDir "secret-$name"; if (-not (Test-Path $f)) { return '' }
  $ss = (Get-Content $f -Raw).Trim() | ConvertTo-SecureString  # Set-Content adds a newline the parser rejects
  [System.Net.NetworkCredential]::new('', $ss).Password
}
function Local-Token {
  $t = Secret-Get 'local'
  if (-not $t) {
    $b = New-Object byte[] 24; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
    $t = [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_'); Secret-Set 'local' $t
  }
  $t
}

# ---- browser: Edge ships with Windows and has working speech recognition; Chrome too. Brave blocks it. ----
function Find-Browser {
  $pf = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { $_ }
  $rel = @('Microsoft\Edge\Application\msedge.exe', 'Google\Chrome\Application\chrome.exe', 'BraveSoftware\Brave-Browser\Application\brave.exe',
           'Mozilla Firefox\firefox.exe', 'Zen Browser\zen.exe')
  foreach ($r in $rel) { foreach ($p in $pf) { $c = Join-Path $p $r; if (Test-Path $c) { return $c } } }
  ''
}
function Open-Browser($url) {
  $app = if ($Cfg.BROWSER_APP) { $Cfg.BROWSER_APP } else { Find-Browser }
  if (-not $app) { Say 'No supported browser found; using the default one (no app window).'; Run { Start-Process $url } "Start-Process $url"; return }
  if ($app -match 'firefox|zen|librewolf|floorp|waterfox') { # Firefox family: no app mode; kiosk is the closest
    $a = if ($Cfg.FULLSCREEN -eq 'yes') { @('--kiosk', $url) } else { @('--new-window', $url) }
  } else {
    $a = @("--app=$url", "--user-data-dir=$(Join-Path $ConfDir 'profile')", '--no-first-run', '--no-default-browser-check')
    if ($Cfg.FULLSCREEN -eq 'yes') { $a += '--start-fullscreen' }
  }
  Run { Start-Process -FilePath $app -ArgumentList $a } (("$app $($a -join ' ')") -replace '#token=[^ ]*', '#token=<redacted>')
}

# ---- local core ----
function Node-Ok {
  $n = Get-Command node -ErrorAction SilentlyContinue; if (-not $n) { return $false }
  $v = (& node -v).TrimStart('v').Split('.'); ([int]$v[0] -gt 22) -or ([int]$v[0] -eq 22 -and [int]$v[1] -ge 13)
}
function Core-Up { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$Port/manifest.webmanifest" | Out-Null; $true } catch { $false } }
function Wait-Core { for ($i = 0; $i -lt 60; $i++) { if (Core-Up) { return $true }; Start-Sleep -Milliseconds 500 }; $false }

function Preflight-Local {
  if (-not (Node-Ok)) { Die 'local mode needs Node 22.13+ (https://nodejs.org). Or use head mode.' }
  if (-not (Test-Path (Join-Path $Repo 'server\index.js'))) { Die "can't find the server at $Repo\server\index.js; clone the repo on this PC." }
  if ($Cfg.PROVIDER -in 'claude', 'hybrid') {
    $c = Get-Command claude -ErrorAction SilentlyContinue
    if (-not $c) { Die "provider is 'claude' but the claude CLI is not on PATH. Install it (native installer), run 'claude' once to log in, or choose 'local' or 'mock' via setup." }
    if ($c.Source -match '\.(cmd|ps1)$') { Die "claude resolves to $($c.Source), a script shim that Node cannot spawn safely. Install the native claude.exe, or set OBELISK_CLAUDE_BIN to the full path of claude.exe." }
  }
}
function Set-CoreEnv {
  $env:OBELISK_TOKEN = Local-Token; $env:OBELISK_PORT = $Port; $env:OBELISK_PROVIDER = $Cfg.PROVIDER
  $env:OBELISK_DATA_DIR = Join-Path $ConfDir 'data'
  if ($Cfg.PROJECTS_ROOT) { $env:OBELISK_PROJECTS_ROOT = $Cfg.PROJECTS_ROOT }
  if ($Cfg.LOCAL_URL) { $env:OBELISK_LOCAL_URL = $Cfg.LOCAL_URL }
  if ($Cfg.LOCAL_MODEL) { $env:OBELISK_LOCAL_MODEL = $Cfg.LOCAL_MODEL }
}
function Start-Core {
  Preflight-Local
  if (Core-Up) { Say "Core already running on :$Port."; return }
  New-Item -ItemType Directory -Force -Path (Join-Path $ConfDir 'data') | Out-Null
  Set-CoreEnv
  if ($Dry) { Say "[dry-run] node server\index.js (hidden, in $Repo, provider $($Cfg.PROVIDER))"; return }
  $p = Start-Process -FilePath (Get-Command node).Source -ArgumentList 'server\index.js' -WorkingDirectory $Repo -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $ConfDir 'core.log') -RedirectStandardError (Join-Path $ConfDir 'core.err.log')
  Set-Content -Path (Join-Path $ConfDir 'core.pid') -Value $p.Id
  if (-not (Wait-Core)) { Die "core did not come up; see $ConfDir\core.err.log" }
}

# ---- commands ----
function Cmd-Setup {
  Load-Conf
  $a = Read-Host "Mode [head/local] ($($Cfg.MODE))"; if ($a) { $Cfg.MODE = $a }
  if ($Cfg.MODE -notin 'head', 'local') { Die 'mode must be head or local' }
  if ($Cfg.MODE -eq 'head') {
    $a = Read-Host "Core URL, e.g. https://homelab.your-tailnet.ts.net ($($Cfg.REMOTE_URL))"; if ($a) { $Cfg.REMOTE_URL = $a }
    if ($Cfg.REMOTE_URL -notmatch '^https://|^http://(127\.0\.0\.1|localhost)') {
      if ($Cfg.REMOTE_URL -match '^http://') { Say "Warning: plain http means no service worker, install or speech recognition. Use 'tailscale serve' for HTTPS." } else { Die 'URL must start with https:// (or http://)' }
    }
    $t = Read-Host 'Access token (OBELISK_TOKEN of the core; hidden)' -AsSecureString
    $plain = [System.Net.NetworkCredential]::new('', $t).Password; if ($plain) { Secret-Set 'remote' $plain }
    Say "Reminder: on the core set OBELISK_ALLOWED_HOSTS to this URL's host name."
  } else {
    $a = Read-Host "Provider [claude/local/hybrid/mock] ($($Cfg.PROVIDER))"; if ($a) { $Cfg.PROVIDER = $a }
    if ($Cfg.PROVIDER -in 'local', 'hybrid') {
      $a = Read-Host "Model server URL, blank = Ollama on this PC ($($Cfg.LOCAL_URL))"; if ($a) { $Cfg.LOCAL_URL = $a }
      $a = Read-Host "Model name, e.g. qwen3:8b ($($Cfg.LOCAL_MODEL))"; if ($a) { $Cfg.LOCAL_MODEL = $a }
    }
    $a = Read-Host "Projects folder for Claude Code runs ($($Cfg.PROJECTS_ROOT))"; if ($a) { $Cfg.PROJECTS_ROOT = $a }
  }
  $a = Read-Host "Open full-screen? [yes/no] ($($Cfg.FULLSCREEN))"; if ($a) { $Cfg.FULLSCREEN = $a }
  $a = Read-Host "Browser exe path, blank = auto-detect Edge/Chrome ($($Cfg.BROWSER_APP))"; if ($a) { $Cfg.BROWSER_APP = $a }
  Save-Conf; Say "Saved to $ConfFile. Run: powershell -ExecutionPolicy Bypass -File `"$Self`" start"
}
function Cmd-Start($override) {
  Load-Conf; if ($override) { $Cfg.MODE = $override }
  switch ($Cfg.MODE) {
    'head' {
      if (-not $Cfg.REMOTE_URL) { Die 'no core URL configured; run setup' }
      $t = Secret-Get 'remote'; if (-not $t) { Die 'no token stored; run setup' }
      Open-Browser "$($Cfg.REMOTE_URL.TrimEnd('/'))/#token=$t"
    }
    'local' { Start-Core; Open-Browser "http://127.0.0.1:$Port/#token=$(Local-Token)" }
    default { Die "unknown mode '$($Cfg.MODE)'" }
  }
}
function Cmd-Stop {
  $f = Join-Path $ConfDir 'core.pid'
  if (Test-Path $f) {
    $id = [int](Get-Content $f); $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'node') { Run { Stop-Process -Id $id } "Stop-Process $id"; Say "Stopped core ($id)." } else { Say 'Core not running.' }
    Remove-Item $f -Force
  } else { Say 'No local core recorded.' }
}
function Cmd-Mode($m) { Load-Conf; if ($m -notin 'head', 'local') { Die 'usage: mode head|local' }; $Cfg.MODE = $m; Save-Conf; Say "Mode is now $m. Re-run install if you use start-at-login." }
function Cmd-Status {
  Load-Conf
  Say "mode:       $($Cfg.MODE)"; Say "core URL:   $(if ($Cfg.REMOTE_URL) { $Cfg.REMOTE_URL } else { '<none>' }) (head mode)"
  Say "provider:   $($Cfg.PROVIDER) (local mode)$(if ($Cfg.PROVIDER -in 'local', 'hybrid') { " $($Cfg.LOCAL_MODEL) @ $(if ($Cfg.LOCAL_URL) { $Cfg.LOCAL_URL } else { 'http://127.0.0.1:11434/v1' })" })"
  Say "fullscreen: $($Cfg.FULLSCREEN)"; Say "local core:  $(if (Core-Up) { "running on :$Port" } else { 'not running' })"
  Say "login start: $(if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { 'installed' } else { 'not installed' })"
}
function Cmd-Install {
  Load-Conf
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Self`" start"
  $trg = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  Run { Register-ScheduledTask -TaskName $TaskName -Action $act -Trigger $trg -Force | Out-Null } "Register-ScheduledTask $TaskName (at logon: start)"
  if (-not $Dry) { Say "Installed. Mode '$($Cfg.MODE)' will start at logon (the core is not restarted if it crashes; re-run start)." }
}
function Cmd-Uninstall { Run { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue } "Unregister-ScheduledTask $TaskName"; Say 'Removed start-at-login.' }

switch ($Command) {
  'setup' { Cmd-Setup } 'start' { Cmd-Start $Arg } 'stop' { Cmd-Stop } 'mode' { Cmd-Mode $Arg }
  'status' { Cmd-Status } 'install' { Cmd-Install } 'uninstall' { Cmd-Uninstall }
  default { Get-Content $Self -TotalCount 14 | ForEach-Object { $_ -replace '^# ?', '' } }
}
