#!/bin/bash
# Sign an unsigned iPhone build of Privacy Code with the provisioning profiles already installed
# on this Mac (Xcode's team profiles for local.t3code.private and its extensions). Needs no
# Apple account in Xcode: nothing is registered or downloaded.
#
# Usage: bin/sign-ios.sh <PrivacyCode.app> <native ios/ project dir>
#
# Each bundle gets the entitlements its target declares, with $(AppIdentifierPrefix) resolved.
# Signing fails if a target asks for an entitlement its profile does not grant.
set -euo pipefail

APP="${1:?usage: sign-ios.sh <app> <ios-project-dir>}"
PROJECT="${2:?usage: sign-ios.sh <app> <ios-project-dir>}"
TEAM="${IOS_TEAM_ID:-5JQ6VLY2L2}"
IDENTITY="${IOS_SIGN_IDENTITY:-Apple Development}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# prepare <bundle> <entitlements source>: embeds the profile and writes $work/<name>.entitlements
prepare() {
  /usr/bin/python3 -I - "$1" "$2" "$TEAM" "$work" <<'PY'
import glob, os, plistlib, subprocess, sys
bundle, source, team, work = sys.argv[1:]
bundle_id = plistlib.load(open(os.path.join(bundle, "Info.plist"), "rb"))["CFBundleIdentifier"]
want_id = f"{team}.{bundle_id}"
best = None
for path in glob.glob(os.path.expanduser("~/Library/Developer/Xcode/UserData/Provisioning Profiles/*.mobileprovision")) + \
            glob.glob(os.path.expanduser("~/Library/MobileDevice/Provisioning Profiles/*.mobileprovision")):
    raw = subprocess.run(["security", "cms", "-D", "-i", path], capture_output=True).stdout
    if not raw:
        continue
    profile = plistlib.loads(raw)
    if profile["Entitlements"].get("application-identifier") != want_id:
        continue
    if best is None or profile["ExpirationDate"] > best[1]["ExpirationDate"]:
        best = (path, profile)
if best is None:
    sys.exit(f"sign-ios: no provisioning profile for {want_id}; open the project in Xcode once to create it")
path, profile = best
granted = profile["Entitlements"]
declared = plistlib.load(open(source, "rb"))
entitlements = {
    "application-identifier": want_id,
    "com.apple.developer.team-identifier": team,
    "get-task-allow": granted.get("get-task-allow", False),
}
for key, value in declared.items():
    if value in ([], "", None):
        continue
    if isinstance(value, list):
        value = [v.replace("$(AppIdentifierPrefix)", f"{team}.") for v in value]
    if key == "keychain-access-groups":
        # The profile grants "<team>.*"; any group under the team prefix is allowed.
        if not all(v.startswith(f"{team}.") for v in value):
            sys.exit(f"sign-ios: {bundle_id} asks for keychain groups outside the team: {value}")
    elif key not in granted or (isinstance(value, list) and not set(value) <= set(granted[key])):
        sys.exit(f"sign-ios: profile for {bundle_id} does not grant {key}={value}")
    entitlements[key] = value
name = os.path.basename(bundle).rsplit(".", 1)[0]
plistlib.dump(entitlements, open(os.path.join(work, f"{name}.entitlements"), "wb"))
subprocess.run(["cp", path, os.path.join(bundle, "embedded.mobileprovision")], check=True)
print(f"sign-ios: {bundle_id} <- {profile['Name']} (expires {profile['ExpirationDate']:%Y-%m-%d})")
PY
}

sign_code() { codesign --force --timestamp=none --sign "$IDENTITY" "$@"; }

sign_nested_frameworks() {
  [ -d "$1/Frameworks" ] || return 0
  find "$1/Frameworks" -maxdepth 1 \( -name '*.framework' -o -name '*.dylib' \) -print0 |
    while IFS= read -r -d '' framework; do sign_code "$framework" >/dev/null; done
}

if [ -d "$APP/PlugIns" ]; then
  for appex in "$APP"/PlugIns/*.appex; do
    [ -d "$appex" ] || continue
    name="$(basename "$appex" .appex)"
    sign_nested_frameworks "$appex"
    prepare "$appex" "$PROJECT/$name/$name.entitlements"
    sign_code --entitlements "$work/$name.entitlements" "$appex"
  done
fi

sign_nested_frameworks "$APP"
name="$(basename "$APP" .app)"
prepare "$APP" "$PROJECT/$name/$name.entitlements"
sign_code --entitlements "$work/$name.entitlements" "$APP"
codesign --verify --deep --strict "$APP"
echo "sign-ios: signed $APP"
