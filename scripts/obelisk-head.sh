#!/usr/bin/env bash
# obelisk-head.sh: turn a Linux box or Mac (e.g. a 2012 MacBook Pro running Ubuntu) into an Obelisk "head".
#
#   head  mode: this machine is only a screen. Opens the HUD from your homelab core
#               (over the tailnet) full-screen in its own browser window. Needs a browser, nothing else.
#   local mode: this machine runs the core and the brain itself (Node 22.13+ and a logged-in
#               `claude`), then opens the HUD on localhost. Works without the homelab.
#
# Usage:  scripts/obelisk-head.sh <command>
#   setup            interactive: choose mode, URL, token
#   start [mode]     start now (optionally override the saved mode for this run)
#   stop             stop the local core (local mode)
#   mode head|local  switch the saved mode
#   status           show config and what is running
#   install          start automatically at login (systemd user service + autostart on Linux, launchd on macOS)
#   uninstall        remove it
#
# Token storage: macOS Keychain, or a 0600 file in ~/.config/obelisk-head on Linux. The token is
# passed to the browser in the URL hash on launch (the page removes it immediately), so it is
# briefly visible in this machine's process list. Single-user machine: fine.
# Set OBELISK_DRY_RUN=1 to print the system-specific commands instead of running them.
set -euo pipefail

OS="$(uname -s)"
CONF_DIR="${OBELISK_HEAD_DIR:-$HOME/.config/obelisk-head}"
CONF="$CONF_DIR/config"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SELF="$REPO/scripts/obelisk-head.sh"
LABEL="com.obelisk.head"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
AUTOSTART="$HOME/.config/autostart/obelisk-head.desktop"
UNIT="$HOME/.config/systemd/user/obelisk-core.service"
LOCAL_PORT="${OBELISK_PORT:-8787}"

MODE=head REMOTE_URL="" BROWSER_APP="" PROVIDER=claude FULLSCREEN=yes PROJECTS_ROOT="" LOCAL_URL="" LOCAL_MODEL=""

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
run() { if [ -n "${OBELISK_DRY_RUN:-}" ]; then printf '[dry-run] %s\n' "$*"; else "$@"; fi; }
bg() { if [ -n "${OBELISK_DRY_RUN:-}" ]; then printf '[dry-run] (background) %s\n' "$*"; else nohup "$@" >/dev/null 2>&1 & fi; }

# ---- config (KEY=VALUE, parsed, never sourced) ----
load_conf() {
  [ -f "$CONF" ] || return 0
  local k v
  while IFS='=' read -r k v; do
    case "$k" in
      MODE|REMOTE_URL|BROWSER_APP|PROVIDER|FULLSCREEN|PROJECTS_ROOT|LOCAL_URL|LOCAL_MODEL) printf -v "$k" '%s' "$v" ;;
    esac
  done < "$CONF"
}
save_conf() {
  mkdir -p "$CONF_DIR"; chmod 700 "$CONF_DIR"
  umask 077
  { echo "MODE=$MODE"; echo "REMOTE_URL=$REMOTE_URL"; echo "BROWSER_APP=$BROWSER_APP"
    echo "PROVIDER=$PROVIDER"; echo "FULLSCREEN=$FULLSCREEN"; echo "PROJECTS_ROOT=$PROJECTS_ROOT"
    echo "LOCAL_URL=$LOCAL_URL"; echo "LOCAL_MODEL=$LOCAL_MODEL"; } > "$CONF"
}

# ---- secrets: macOS Keychain, or a 0600 file (reliable on a headless-login Linux box) ----
secret_set() { # name value
  if [ "$OS" = Darwin ]; then
    run security add-generic-password -U -a obelisk-head -s "obelisk-$1" -w "$2"
  else
    mkdir -p "$CONF_DIR"; ( umask 077; printf '%s' "$2" > "$CONF_DIR/secret-$1" )
  fi
}
secret_get() {
  if [ "$OS" = Darwin ] && [ -z "${OBELISK_DRY_RUN:-}" ]; then
    security find-generic-password -a obelisk-head -s "obelisk-$1" -w 2>/dev/null || true
  elif [ -f "$CONF_DIR/secret-$1" ]; then cat "$CONF_DIR/secret-$1"
  else true; fi
}

# ---- browser ----
find_browser() { # Chromium family first (app-window mode), then Firefox family (kiosk)
  local c
  for c in google-chrome google-chrome-stable chromium chromium-browser brave-browser brave microsoft-edge zen-browser zen firefox; do
    if command -v "$c" >/dev/null 2>&1; then printf '%s' "$c"; return 0; fi
  done
  return 0
}
is_snap() { # a snap-confined browser cannot use a profile dir outside its sandbox
  local p; p="$(command -v "$1" 2>/dev/null || true)"; [ -n "$p" ] || return 1
  case "$(readlink -f "$p" 2>/dev/null || echo "$p")" in /snap/*|*/snap) return 0 ;; esac
  head -c 400 "$p" 2>/dev/null | grep -qi 'snap' && return 0
  return 1
}
open_browser() { # url
  local url="$1" app="$BROWSER_APP" c flags
  if [ "$OS" = Darwin ]; then
    if [ -z "$app" ]; then
      for c in "Google Chrome" "Brave Browser" "Chromium" "Microsoft Edge"; do
        if [ -d "/Applications/$c.app" ]; then app="$c"; break; fi
      done
    fi
    if [ -z "$app" ]; then say "No Chromium-family browser found; using Safari (no app window, no kiosk)."; run open -a Safari "$url"; return; fi
    flags=(--user-data-dir="$CONF_DIR/profile" --app="$url" --no-first-run --no-default-browser-check)
    [ "$FULLSCREEN" = yes ] && flags+=(--start-fullscreen)
    run open -na "$app" --args "${flags[@]}"; return
  fi
  # Linux. BROWSER_APP may be a command with arguments, e.g. "flatpak run app.zen_browser.zen".
  [ -n "$app" ] || app="$(find_browser)"
  [ -n "$app" ] || { command -v xdg-open >/dev/null 2>&1 || die "no browser found (install chromium, google-chrome, zen or firefox)."; bg xdg-open "$url"; return; }
  local cmd; read -r -a cmd <<< "$app"
  case "$app" in
    *firefox*|*zen*|*librewolf*|*floorp*|*waterfox*) # Firefox family: no --app mode; kiosk is the closest thing
      if [ "$FULLSCREEN" = yes ]; then bg "${cmd[@]}" --kiosk "$url"; else bg "${cmd[@]}" --new-window "$url"; fi; return ;;
  esac
  flags=(--app="$url" --no-first-run --no-default-browser-check)
  is_snap "${cmd[0]}" || flags+=(--user-data-dir="$CONF_DIR/profile")
  [ "$FULLSCREEN" = yes ] && flags+=(--start-fullscreen)
  bg "${cmd[@]}" "${flags[@]}"
}

# ---- local core ----
node_ok() { command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'; }
core_up() { curl -fsS -o /dev/null "http://127.0.0.1:$LOCAL_PORT/manifest.webmanifest" 2>/dev/null; }
wait_core() { local i; for i in $(seq 1 60); do core_up && return 0; sleep 0.5; done; return 1; }
core_unit_enabled() { [ "$OS" = Linux ] && command -v systemctl >/dev/null 2>&1 && systemctl --user is-enabled --quiet obelisk-core.service 2>/dev/null; }

local_token() {
  local t; t="$(secret_get local)"
  if [ -z "$t" ]; then t="$(node -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))')"; secret_set local "$t"; fi
  printf '%s' "$t"
}

core_env() { # prints KEY=VALUE lines for the local core
  echo "OBELISK_TOKEN=$(local_token)"; echo "OBELISK_PORT=$LOCAL_PORT"; echo "OBELISK_PROVIDER=$PROVIDER"
  echo "OBELISK_DATA_DIR=$CONF_DIR/data"
  [ -n "$PROJECTS_ROOT" ] && echo "OBELISK_PROJECTS_ROOT=$PROJECTS_ROOT"
  [ -n "$LOCAL_URL" ] && echo "OBELISK_LOCAL_URL=$LOCAL_URL"
  [ -n "$LOCAL_MODEL" ] && echo "OBELISK_LOCAL_MODEL=$LOCAL_MODEL"
  return 0
}

preflight_local() {
  node_ok || die "local mode needs Node 22.13+ (found: $(node -v 2>/dev/null || echo none)). Install a newer Node (nodejs from apt if recent enough, NodeSource, or nvm), or use head mode."
  [ -f "$REPO/server/index.js" ] || die "can't find the server at $REPO/server/index.js; clone the repo on this machine."
  if [ "$PROVIDER" = claude ] || [ "$PROVIDER" = hybrid ]; then
    command -v claude >/dev/null 2>&1 || die "provider is 'claude' but the claude CLI is not on PATH. Install it and run 'claude' once to log in, or choose 'local' or 'mock' via 'setup'."
  fi
}

start_core_background() {
  preflight_local
  if core_up; then say "Core already running on :$LOCAL_PORT."; return; fi
  if core_unit_enabled; then say "Waiting for the obelisk-core service..."; wait_core && return; die "obelisk-core.service did not come up; see: journalctl --user -u obelisk-core"; fi
  mkdir -p "$CONF_DIR/data"
  local args=() line
  while IFS= read -r line; do args+=("$line"); done < <(core_env)
  ( cd "$REPO" || exit 1; nohup env "${args[@]}" node server/index.js >> "$CONF_DIR/core.log" 2>&1 & echo $! > "$CONF_DIR/core.pid" )
  wait_core || die "core did not come up; see $CONF_DIR/core.log"
}

# ---- commands ----
cmd_setup() {
  mkdir -p "$CONF_DIR"; load_conf
  local ans
  read -r -p "Mode [head/local] (${MODE}): " ans; [ -n "$ans" ] && MODE="$ans"
  case "$MODE" in head|local) ;; *) die "mode must be head or local" ;; esac
  if [ "$MODE" = head ]; then
    read -r -p "Core URL, e.g. https://homelab.your-tailnet.ts.net (${REMOTE_URL}): " ans; [ -n "$ans" ] && REMOTE_URL="$ans"
    case "$REMOTE_URL" in https://*|http://127.0.0.1*|http://localhost*) ;; http://*) say "Warning: plain http means no service worker, install or speech recognition. Use 'tailscale serve' for HTTPS." ;; *) die "URL must start with https:// (or http://)" ;; esac
    read -r -s -p "Access token (OBELISK_TOKEN of the core; hidden): " ans; echo
    [ -n "$ans" ] && secret_set remote "$ans"
    say "Reminder: on the homelab set OBELISK_ALLOWED_HOSTS to this URL's host name."
  else
    read -r -p "Provider [claude/local/hybrid/mock] (${PROVIDER}): " ans; [ -n "$ans" ] && PROVIDER="$ans"
    if [ "$PROVIDER" = local ] || [ "$PROVIDER" = hybrid ]; then
      read -r -p "Model server URL, blank = Ollama on this machine (${LOCAL_URL}): " ans; [ -n "$ans" ] && LOCAL_URL="$ans"
      read -r -p "Model name, e.g. qwen3:8b (${LOCAL_MODEL}): " ans; [ -n "$ans" ] && LOCAL_MODEL="$ans"
    fi
    read -r -p "Projects folder for Claude Code runs (${PROJECTS_ROOT:-none}): " ans; [ -n "$ans" ] && PROJECTS_ROOT="$ans"
  fi
  read -r -p "Open full-screen? [yes/no] (${FULLSCREEN}): " ans; [ -n "$ans" ] && FULLSCREEN="$ans"
  read -r -p "Browser command, blank = auto-detect; e.g. zen-browser (${BROWSER_APP:-auto}): " ans; [ -n "$ans" ] && BROWSER_APP="$ans"
  save_conf; say "Saved to $CONF. Run: $SELF start"
}

cmd_start() {
  load_conf; [ -n "${1:-}" ] && MODE="$1"
  case "$MODE" in
    head)
      [ -n "$REMOTE_URL" ] || die "no core URL configured; run: $SELF setup"
      local t; t="$(secret_get remote)"; [ -n "$t" ] || die "no token stored; run: $SELF setup"
      open_browser "${REMOTE_URL%/}/#token=$t" ;;
    local)
      start_core_background
      open_browser "http://127.0.0.1:$LOCAL_PORT/#token=$(local_token)" ;;
    *) die "unknown mode '$MODE'" ;;
  esac
}

cmd_stop() {
  if core_unit_enabled; then run systemctl --user stop obelisk-core.service; say "Stopped obelisk-core.service (it will start again at next login)."; return; fi
  if [ -f "$CONF_DIR/core.pid" ]; then
    local pid; pid="$(cat "$CONF_DIR/core.pid")"
    if kill -0 "$pid" 2>/dev/null; then kill "$pid" && say "Stopped core ($pid)."; else say "Core not running."; fi
    rm -f "$CONF_DIR/core.pid"
  else say "No local core recorded."; fi
}

cmd_mode() { load_conf; case "${1:-}" in head|local) MODE="$1"; save_conf; say "Mode is now $MODE. Re-run 'install' if you use start-at-login." ;; *) die "usage: mode head|local" ;; esac; }

cmd_status() {
  load_conf
  say "mode:      $MODE"; say "core URL:  ${REMOTE_URL:-<none>} (head mode)"; say "provider:  $PROVIDER (local mode)"; say "fullscreen: $FULLSCREEN"
  if core_up; then say "local core: running on :$LOCAL_PORT"; else say "local core: not running"; fi
  if [ -f "$PLIST" ] || [ -f "$AUTOSTART" ]; then say "login start: installed"; else say "login start: not installed"; fi
}

# Foreground core for a supervisor (systemd / launchd): env from config, exec node.
cmd_core_foreground() {
  load_conf; preflight_local; mkdir -p "$CONF_DIR/data"
  local args=() line; while IFS= read -r line; do args+=("$line"); done < <(core_env)
  cd "$REPO" && exec env "${args[@]}" node server/index.js
}
# macOS launchd entry point: local mode runs the core in the foreground and opens the UI once it is up.
cmd_run_foreground() {
  load_conf
  if [ "$MODE" = local ]; then
    ( wait_core && open_browser "http://127.0.0.1:$LOCAL_PORT/#token=$(local_token)" ) >/dev/null 2>&1 &
    cmd_core_foreground
  else
    cmd_start head
  fi
}

xml_esc() { printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }

cmd_install() {
  load_conf
  if [ "$OS" = Darwin ]; then
    mkdir -p "$(dirname "$PLIST")" "$CONF_DIR"
    local keep=false; [ "$MODE" = local ] && keep=true
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$(xml_esc "$SELF")</string><string>run-foreground</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(xml_esc "$PATH")</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><$keep/>
  <key>StandardOutPath</key><string>$CONF_DIR/launchd.log</string>
  <key>StandardErrorPath</key><string>$CONF_DIR/launchd.log</string>
</dict></plist>
EOF
    run launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    run launchctl bootstrap "gui/$(id -u)" "$PLIST"
  else
    # The window starts with the desktop session; in local mode the core is a systemd user service
    # so it restarts on failure and is up before the window asks for it.
    mkdir -p "$(dirname "$AUTOSTART")"
    cat > "$AUTOSTART" <<EOF
[Desktop Entry]
Type=Application
Name=Obelisk Head
Exec=/bin/bash "$SELF" start
X-GNOME-Autostart-enabled=true
EOF
    if [ "$MODE" = local ]; then
      mkdir -p "$(dirname "$UNIT")"
      cat > "$UNIT" <<EOF
[Unit]
Description=Obelisk core

[Service]
ExecStart=/bin/bash "$SELF" core-foreground
Environment="PATH=$PATH"
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
      run systemctl --user daemon-reload
      run systemctl --user enable --now obelisk-core.service
    else
      run systemctl --user disable --now obelisk-core.service 2>/dev/null || true
    fi
  fi
  say "Installed. Mode '$MODE' will start at login."
}

cmd_uninstall() {
  if [ "$OS" = Darwin ]; then run launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true; rm -f "$PLIST"
  else
    run systemctl --user disable --now obelisk-core.service 2>/dev/null || true
    rm -f "$UNIT" "$AUTOSTART"; run systemctl --user daemon-reload 2>/dev/null || true
  fi
  say "Removed start-at-login."
}

case "${1:-help}" in
  setup) cmd_setup ;;
  start) shift; cmd_start "${1:-}" ;;
  stop) cmd_stop ;;
  mode) shift; cmd_mode "${1:-}" ;;
  status) cmd_status ;;
  install) cmd_install ;;
  uninstall) cmd_uninstall ;;
  core-foreground) cmd_core_foreground ;;
  run-foreground) cmd_run_foreground ;;
  *) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//' ;;
esac
