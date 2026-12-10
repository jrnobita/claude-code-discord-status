#!/usr/bin/env bash
# Installs the ready-built Social SDK bridge from GitHub Releases, so the Discord card
# stays up with the Discord app closed. No SDK download or Discord developer app needed.
#
#   curl -fsSL https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/social/get.sh | bash
#   curl -fsSL .../social/get.sh | bash -s -- --uninstall
set -euo pipefail

REPO="jrnobita/claude-code-discord-status"
ASSET="claude-presence-social-macos.tar.gz"
URL="https://github.com/$REPO/releases/latest/download/$ASSET"
DEST="$HOME/.claude-presence/social"
CONFIG="$HOME/.claude-presence/config.json"
LABEL="com.claude-presence.social"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

say() { printf '\033[1;35m›\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }

# Set or unset discordRpc in the daemon config (Node is there: the daemon needs it)
set_discord_rpc() {
  mkdir -p "$(dirname "$CONFIG")"
  node -e '
    const fs = require("fs"); const [path, value] = process.argv.slice(1);
    let c = {}; try { c = JSON.parse(fs.readFileSync(path, "utf8")); } catch {}
    if (value === "default") delete c.discordRpc; else c.discordRpc = value === "true";
    fs.writeFileSync(path, JSON.stringify(c, null, 2) + "\n");
  ' "$CONFIG" "$1"
}

# bootout returns before the old agent has exited; wait so bootstrap doesn't fail with EIO
stop_agent() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  for _ in $(seq 1 50); do
    launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || return 0
    sleep 0.2
  done
}

start_agent() {
  for _ in 1 2 3 4 5; do
    launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null && return 0
    sleep 1
  done
  die "launchd would not start the bridge. Try: launchctl bootstrap $DOMAIN $PLIST"
}

restart_daemon() {
  if command -v claude-presence >/dev/null 2>&1; then
    claude-presence stop >/dev/null 2>&1 || true
    (claude-presence start >/dev/null 2>&1 &)
  fi
}

[ "$(uname)" = "Darwin" ] || die "The ready-built bridge is macOS only for now. On Linux, build it: see social/README in the repo."
major="$(sw_vers -productVersion | cut -d. -f1)"
[ "$major" -ge 12 ] || die "Needs macOS 12 or newer."
command -v node >/dev/null 2>&1 || die "Node.js not found. Install the daemon first: npm install -g claude-code-discord-status"

if [ "${1:-}" = "--uninstall" ]; then
  say "Removing the bridge"
  stop_agent
  rm -f "$PLIST"
  rm -rf "$DEST"
  rm -f "$HOME/.claude-presence/social-token.json"
  set_discord_rpc default
  restart_daemon
  say "Done. The daemon sends the card to the Discord app again."
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

say "Downloading the bridge"
curl -fsSL "$URL" -o "$tmp/$ASSET" || die "Download failed: $URL"
curl -fsSL "$URL.sha256" -o "$tmp/$ASSET.sha256" || die "Checksum download failed"
expected="$(awk '{print $1}' "$tmp/$ASSET.sha256")"
actual="$(shasum -a 256 "$tmp/$ASSET" | awk '{print $1}')"
[ "$expected" = "$actual" ] || die "Checksum mismatch. Not installing."

say "Installing to $DEST"
stop_agent
mkdir -p "$DEST"
tar -xzf "$tmp/$ASSET" -C "$DEST"
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

set_discord_rpc false

mkdir -p "$(dirname "$PLIST")"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DEST/claude-presence-social</string></array>
  <key>WorkingDirectory</key><string>$DEST</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$HOME/.claude-presence/social.log</string>
  <key>StandardErrorPath</key><string>$HOME/.claude-presence/social.log</string>
</dict>
</plist>
PL
start_agent
restart_daemon

if [ -f "$HOME/.claude-presence/social-token.json" ]; then
  say "Installed. You're already authorized, so the card is back in a few seconds."
else
  say "Installed. Discord will ask you once to connect \"Claude Code\": click Authorize"
  say "(it opens in the Discord app, or in your browser if Discord is closed)."
fi
say "Log: ~/.claude-presence/social.log    Uninstall: add --uninstall"
