# Start the Obelisk core and open the HUD.
#
#   .\start.cmd                  (double-click it, or run from a terminal)
#   .\start.cmd -Provider claude  mock | claude | local | hybrid (default: OBELISK_PROVIDER in .env, else mock)
#   .\start.cmd -NoBrowser        just run the core
#   .\start.cmd -NoTailnet        don't offer the HUD to your other Tailscale devices
#
# The first run saves a random OBELISK_TOKEN to .env (git-ignored) so the HUD URL stays the
# same across restarts. Closing this window or pressing Ctrl+C stops the core.
param(
  [ValidateSet('mock', 'claude', 'local', 'hybrid')][string]$Provider,
  [switch]$NoBrowser,
  [switch]$NoTailnet
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Fail($msg) { Write-Host "`n$msg`n" -ForegroundColor Red; if ($Host.Name -eq 'ConsoleHost') { Read-Host 'Press Enter to close' | Out-Null }; exit 1 }

# --- Node 22.13+ ---
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js is not installed. Install it with:  winget install OpenJS.NodeJS' }
$nodeVersion = [version]((node -v).Trim().TrimStart('v'))
if ($nodeVersion -lt [version]'22.13.0') { Fail "Node $nodeVersion is too old; Obelisk needs 22.13 or newer.  winget upgrade OpenJS.NodeJS" }

# --- settings: this shell's environment wins, then .env ---
$envFile = Join-Path $root '.env'
$cfg = @{}
if (Test-Path $envFile) {
  foreach ($line in [IO.File]::ReadAllLines($envFile)) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') { $cfg[$Matches[1]] = $Matches[2].Trim('"', "'") }
  }
}
function Setting($name, $default) {
  $v = [Environment]::GetEnvironmentVariable($name)
  if ($v) { return $v }
  if ($cfg.ContainsKey($name) -and $cfg[$name]) { return $cfg[$name] }
  return $default
}

$token = Setting 'OBELISK_TOKEN' $null
if (-not $token) {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $utf8 = New-Object Text.UTF8Encoding($false) # no BOM: Node would read it as part of the first key
  $prefix = if ((Test-Path $envFile) -and -not ([IO.File]::ReadAllText($envFile).EndsWith("`n"))) { "`r`n" } else { '' }
  [IO.File]::AppendAllText($envFile, "${prefix}OBELISK_TOKEN=$token`r`n", $utf8)
  Write-Host 'Saved a new access token to .env (keep it private).' -ForegroundColor DarkYellow
}
$port = [int](Setting 'OBELISK_PORT' 8787)
$url = "http://127.0.0.1:$port/#token=$token"

function Test-Port($p) {
  $c = New-Object Net.Sockets.TcpClient
  try { $c.ConnectAsync('127.0.0.1', $p).Wait(300) -and $c.Connected } catch { $false } finally { $c.Dispose() }
}

# --- what this mode needs (warnings only: the core reports the details) ---
$mode = if ($Provider) { $Provider } else { Setting 'OBELISK_PROVIDER' 'mock' }
if ($mode -in 'claude', 'hybrid') {
  $bin = Setting 'OBELISK_CLAUDE_BIN' 'claude'
  $cmd = Get-Command $bin -ErrorAction SilentlyContinue
  $native = Join-Path $env:USERPROFILE '.local\bin\claude.exe' # where the native installer puts it
  if (-not $cmd -and $bin -eq 'claude' -and (Test-Path $native)) { $env:OBELISK_CLAUDE_BIN = $native; $cmd = Get-Command $native } # PATH not refreshed in this window yet
  if (-not $cmd) { Write-Host "WARNING: the claude CLI ($bin) was not found. Install it:  irm https://claude.ai/install.ps1 | iex   then run 'claude' once to log in." -ForegroundColor Yellow }
  elseif ($cmd.Source -like '*.cmd') { Write-Host "WARNING: '$bin' is the npm .cmd shim, which Node cannot start. Install the native claude.exe, or set OBELISK_CLAUDE_BIN in .env." -ForegroundColor Yellow }
}
if ($mode -in 'local', 'hybrid') {
  $localUrl = (Setting 'OBELISK_LOCAL_URL' 'http://127.0.0.1:11434/v1').TrimEnd('/')
  try { Invoke-WebRequest "$localUrl/models" -UseBasicParsing -TimeoutSec 3 | Out-Null }
  catch {
    $what = if ($mode -eq 'hybrid') { 'Messages will go to Claude until it is up.' } else { 'Local mode cannot answer until it is up.' }
    Write-Host "WARNING: no local model server at $localUrl (start Ollama: 'ollama serve'). $what" -ForegroundColor Yellow
  }
}

# --- Tailscale: let your other devices reach the HUD at https://<this-pc>.<tailnet>.ts.net ---
# `tailscale serve` proxies the tailnet name to the core on 127.0.0.1; nothing is exposed beyond
# your tailnet, and every request still needs the token. Skipped with -NoTailnet.
$tsUrl = $null; $tsWait = $null
if (-not $NoTailnet) {
  $tsCmd = Get-Command tailscale -ErrorAction SilentlyContinue
  $tsExe = if ($tsCmd) { $tsCmd.Source } elseif (Test-Path "$env:ProgramFiles\Tailscale\tailscale.exe") { "$env:ProgramFiles\Tailscale\tailscale.exe" } else { $null }
  if ($tsExe) {
    $st = $null; try { $st = (& $tsExe status --json 2>$null | Out-String) | ConvertFrom-Json } catch { }
    if ($st -and $st.BackendState -eq 'Running' -and $st.Self.DNSName) {
      $tsHost = $st.Self.DNSName.TrimEnd('.')
      $env:OBELISK_ALLOWED_HOSTS = ((@((Setting 'OBELISK_ALLOWED_HOSTS' '') -split ',') + $tsHost) | Where-Object { $_ } | Select-Object -Unique) -join ','
      $serving = (& $tsExe serve status --json 2>$null | Out-String) -match [regex]::Escape("127.0.0.1:$port")
      if ($serving) { $tsUrl = "https://$tsHost/#token=$token" }
      else {
        $tsOut = Join-Path $env:TEMP "obelisk-ts-serve-$PID.txt"
        $tsWait = Start-Process $tsExe -ArgumentList 'serve', '--bg', '--https=443', "http://127.0.0.1:$port" -NoNewWindow -PassThru -RedirectStandardOutput $tsOut -RedirectStandardError "$tsOut.err"
        if ($tsWait.WaitForExit(10000) -and $tsWait.ExitCode -eq 0) { $tsUrl = "https://$tsHost/#token=$token"; $tsWait = $null }
        else {
          $msg = ((Get-Content $tsOut, "$tsOut.err" -ErrorAction SilentlyContinue) -join "`n")
          $enable = [regex]::Match($msg, 'https://login\.tailscale\.com/\S+').Value
          if ($enable) {
            Write-Host "`nTailscale Serve is not enabled on your tailnet yet. Open this link once to allow it:" -ForegroundColor Yellow
            Write-Host "  $enable" -ForegroundColor Yellow
            Write-Host "The tailnet link below starts working as soon as you approve (no restart needed).`n" -ForegroundColor Yellow
            $tsUrl = "https://$tsHost/#token=$token"
          } else {
            Write-Host "WARNING: could not set up tailscale serve: $($msg.Trim())" -ForegroundColor Yellow
            if (-not $tsWait.HasExited) { $tsWait.Kill() }; $tsWait = $null
          }
        }
      }
    } else { Write-Host 'Tailscale is installed but not connected; the HUD is only on this PC.' -ForegroundColor DarkYellow }
  }
}

# --- already running? just open it ---
if (Test-Port $port) {
  Write-Host "Obelisk is already running on port $port."
  if (-not $NoBrowser) { Start-Process $url }
  exit 0
}

# --- start the core in this window ---
$nodeArgs = @('--env-file-if-exists=.env', 'server/index.js')
if ($Provider) { $nodeArgs += "--provider=$Provider" }
$env:OBELISK_TOKEN = $token # the same token whether it came from .env or was just made
Write-Host "Starting Obelisk$(if ($Provider) { " ($Provider)" }) ... Ctrl+C or close this window to stop.`n" -ForegroundColor Cyan
$proc = Start-Process node -ArgumentList $nodeArgs -NoNewWindow -PassThru

$deadline = (Get-Date).AddSeconds(20)
while (-not (Test-Port $port)) {
  if ($proc.HasExited) { Fail "The core stopped during startup (exit code $($proc.ExitCode)). See the messages above." }
  if ((Get-Date) -gt $deadline) { Fail "The core did not open port $port within 20 seconds." }
  Start-Sleep -Milliseconds 250
}
Write-Host "`nHUD on this PC: http://127.0.0.1:$port  (the browser link carries the token)" -ForegroundColor Green
if ($tsUrl) {
  Write-Host "On your other devices (phone, iPad, laptop) signed in to Tailscale, open:" -ForegroundColor Green
  Write-Host "  $tsUrl" -ForegroundColor Cyan
  Write-Host "Bookmark it or add it to the home screen. The token in it is a password: don't share it.`n" -ForegroundColor DarkGray
} else { Write-Host '' }
if (-not $NoBrowser) { Start-Process $url }

$proc.WaitForExit()
if ($tsWait -and -not $tsWait.HasExited) { $tsWait.Kill() } # still waiting for approval: stop asking
exit $proc.ExitCode
