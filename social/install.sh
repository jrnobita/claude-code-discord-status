#!/usr/bin/env bash
# Builds the Social SDK bridge, installs it to ~/.claude-presence/social and
# registers a login agent so it starts on boot and restarts if it exits.
#   social/install.sh <discord-application-id>
set -euo pipefail
cd "$(dirname "$0")"

APP_ID="${1:-}"
CONFIG="$HOME/.claude-presence/config.json"
DEST="$HOME/.claude-presence/social"
LABEL="com.claude-presence.social"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

./build.sh
mkdir -p "$DEST"
cp build/claude-presence-social build/libdiscord_partner_sdk.* "$DEST/"

# socialAppId + turn off the daemon's desktop RPC (the bridge sends the card now)
mkdir -p "$(dirname "$CONFIG")"
[ -f "$CONFIG" ] || echo '{}' > "$CONFIG"
python3 - "$CONFIG" "$APP_ID" <<'PY'
import json, sys
path, app_id = sys.argv[1], sys.argv[2]
c = json.load(open(path))
if app_id:
    c["socialAppId"] = app_id
if not c.get("socialAppId"):
    sys.exit("Pass your Discord application id: social/install.sh <id>")
c["discordRpc"] = False
json.dump(c, open(path, "w"), indent=2)
open(path, "a").write("\n")
PY

if [ "$(uname)" != "Darwin" ]; then
  echo "Installed to $DEST. Run $DEST/claude-presence-social under systemd or similar."
  exit 0
fi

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
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo "Bridge installed and running. Restart the daemon so it stops using desktop RPC:"
echo "  claude-presence stop && claude-presence start"
echo "First run asks you to authorize (in the Discord app, or your browser). Log: ~/.claude-presence/social.log"
