#!/usr/bin/env bash
# Builds claude-presence-social against the Discord Social SDK.
# Put the unzipped SDK at social/discord_social_sdk (or set DISCORD_SOCIAL_SDK).
set -euo pipefail
cd "$(dirname "$0")"

SDK="${DISCORD_SOCIAL_SDK:-discord_social_sdk}"
if [ ! -f "$SDK/include/discordpp.h" ]; then
  echo "Discord Social SDK not found at $SDK (expected $SDK/include/discordpp.h)." >&2
  echo "Download the C++ SDK from your app's Developer Portal page (Discord Social SDK > Downloads)" >&2
  echo "and unzip it so that social/discord_social_sdk/include exists." >&2
  exit 1
fi

case "$(uname)" in
  Darwin)
    LIB=libdiscord_partner_sdk.dylib
    RPATH='-Wl,-rpath,@executable_path'
    CXX="${CXX:-clang++}"
    # Universal (Apple Silicon + Intel), same floor as the SDK
    ARCH_FLAGS=(-arch arm64 -arch x86_64 -mmacosx-version-min=12.0)
    ;;
  *)
    LIB=libdiscord_partner_sdk.so
    RPATH='-Wl,-rpath,$ORIGIN'
    CXX="${CXX:-g++}"
    ARCH_FLAGS=()
    ;;
esac

mkdir -p build
"$CXX" -std=c++20 -O2 "${ARCH_FLAGS[@]}" -I"$SDK/include" claude-presence-social.cpp \
  -L"$SDK/lib/release" -ldiscord_partner_sdk "$RPATH" \
  -o build/claude-presence-social
cp "$SDK/lib/release/$LIB" build/
echo "Built social/build/claude-presence-social"
