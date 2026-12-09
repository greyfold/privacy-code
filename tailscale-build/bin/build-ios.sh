#!/bin/bash
# Build the privacy-hardened Privacy Code iOS app.
#
# Usage: [SOURCE_REPO=<path or url>] bin/build-ios.sh [simulator|device] [ref]
#
#   ref          checks the ref out into src-ios/ (from SOURCE_REPO, default upstream), then
#                renames it (bin/rebrand.sh) and hardens it (bin/harden-ios.sh). Without a ref,
#                src-ios/ is built as it stands.
#   device       signs with the team profiles installed on this Mac (bin/sign-ios.sh, team
#                IOS_TEAM_ID) and, when IOS_DEVICE is set or one iPhone is paired, installs it.
#
# Hardening: no Privacy Connect (Clerk, relay), no crash/startup reporting (expo-observe), no
# OTLP traces, no OTA update feed, no associated domains, no remote push. See ios/PRIVACY.md.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/src-ios"
APP="$SRC/apps/mobile"
TARGET="${1:-simulator}"
REF="${2:-}"
[ -f "$ROOT/config.env" ] && . "$ROOT/config.env"
export IOS_TEAM_ID="${IOS_TEAM_ID:-5JQ6VLY2L2}"
export PATH="$SRC/node_modules/.bin:$ROOT/toolchain/node-v26.13.1-darwin-arm64/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8
log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

# Connect, telemetry and update settings come only from the environment: never let any through.
while IFS='=' read -r name _; do
  case "$name" in T3CODE_*|VITE_*|EXPO_PUBLIC_*|CLERK_*) unset "$name" ;; esac
done < <(env)

if [ -n "$REF" ]; then
  repo="${SOURCE_REPO:-https://github.com/pingdotgg/t3code.git}"
  log "Checking out $REF from $repo"
  [ -d "$SRC/.git" ] || git init --quiet "$SRC"
  git -C "$SRC" fetch --quiet --force "$repo" "$REF"
  git -C "$SRC" checkout --quiet --force --detach FETCH_HEAD
  git -C "$SRC" reset --quiet --hard FETCH_HEAD
  git -C "$SRC" clean --quiet -fdx -e node_modules
  "$ROOT/bin/rebrand.sh" "$SRC"
  "$ROOT/bin/harden-ios.sh" "$SRC"
  (cd "$SRC" && CI=1 pnpm install --frozen-lockfile)
fi
[ -d "$APP" ] || { echo "build-ios: no source in $SRC; pass a ref" >&2; exit 1; }

# A repo-root .env is what turns Privacy Connect on. Never let one survive.
rm -f "$SRC/.env" "$SRC/.env.local"

cd "$APP"
log "Generating the native project"
APP_VARIANT=production EXPO_NO_GIT_STATUS=1 CI=1 npx expo prebuild --clean --platform ios --no-install
(cd ios && pod install)
if grep -qE '^  - (ClerkExpo|ExpoObserve)\b' ios/Podfile.lock; then
  echo "build-ios: FAIL Clerk or expo-observe native code is linked (autolinking exclude ignored?)" >&2
  exit 1
fi

cd ios
if [ "$TARGET" = device ]; then
  OUT="$ROOT/ios/build-device"
  log "Building for iPhone"
  xcodebuild -workspace PrivacyCode.xcworkspace -scheme PrivacyCode \
    -configuration Release -sdk iphoneos -destination "generic/platform=iOS" \
    -derivedDataPath "$OUT" CODE_SIGNING_ALLOWED=NO build | tail -30
  built="$OUT/Build/Products/Release-iphoneos/PrivacyCode.app"
  [ -d "$built" ] || { echo "build-ios: no app at $built" >&2; exit 1; }
  "$ROOT/bin/sign-ios.sh" "$built" "$APP/ios"
else
  OUT="$ROOT/ios/build"
  log "Building for the iOS Simulator"
  xcodebuild -workspace PrivacyCode.xcworkspace -scheme PrivacyCode \
    -configuration Release -sdk iphonesimulator -destination "generic/platform=iOS Simulator" \
    -derivedDataPath "$OUT" CODE_SIGNING_ALLOWED=NO build | tail -30
  built="$OUT/Build/Products/Release-iphonesimulator/PrivacyCode.app"
fi
[ -d "$built" ] || { echo "build-ios: no app at $built" >&2; exit 1; }

"$ROOT/bin/verify-ios.sh" "$built"

if [ "$TARGET" = device ]; then
  device="${IOS_DEVICE:-}"
  if [ -z "$device" ]; then
    devices="$(xcrun devicectl list devices 2>/dev/null | grep -E 'iPhone|iPad' | grep available | grep -oE '[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}' || true)"
    [ "$(printf '%s\n' "$devices" | grep -c .)" = 1 ] && device="$devices"
  fi
  if [ -n "$device" ]; then
    log "Installing on $device"
    xcrun devicectl device install app --device "$device" "$built"
  else
    log "Built $built (set IOS_DEVICE to install it)"
  fi
fi
log "Done: $built"
