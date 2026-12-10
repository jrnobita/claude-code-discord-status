#!/usr/bin/env bash
# Cross-compiles the bridge for Windows (x64 and ARM64) from macOS or Linux with Zig.
# Needs the Windows files from Discord's SDK zip in social/discord_social_sdk/
# (lib/release/[arm64/]discord_partner_sdk.lib and bin/release/[arm64/]discord_partner_sdk.dll).
#   brew install zig && social/build-windows.sh
set -euo pipefail
cd "$(dirname "$0")"

SDK=discord_social_sdk
command -v zig >/dev/null || { echo "zig not found (brew install zig)" >&2; exit 1; }

build() {
  local target="$1" sub="$2" out="build/windows-$3"
  [ -f "$SDK/lib/release/${sub}discord_partner_sdk.lib" ] || {
    echo "Missing $SDK/lib/release/${sub}discord_partner_sdk.lib (unzip the Windows files from the SDK)" >&2
    exit 1
  }
  mkdir -p "$out"
  # -Wl,--subsystem,windows: no console window when it starts at login
  zig c++ -target "$target" -std=c++20 -O2 -I"$SDK/include" claude-presence-social.cpp \
    "$SDK/lib/release/${sub}discord_partner_sdk.lib" -lws2_32 \
    -Wl,--subsystem,windows -static -o "$out/claude-presence-social.exe"
  cp "$SDK/bin/release/${sub}discord_partner_sdk.dll" "$out/"
  echo "Built $out/claude-presence-social.exe"
}

build x86_64-windows-gnu "" x64
build aarch64-windows-gnu "arm64/" arm64
