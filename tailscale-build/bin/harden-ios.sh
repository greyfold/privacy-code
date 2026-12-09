#!/bin/bash
# Remove every connection to upstream's own infrastructure from the iOS app (apps/mobile) of a
# source tree: Privacy Connect (Clerk, relay), crash and startup reports (expo-observe), OTLP
# traces, the OTA update feed, associated domains and remote push. See ios/PRIVACY.md.
#
# Usage: bin/harden-ios.sh <source-root>     (run after bin/rebrand.sh, on a fresh checkout)
#
# Every edit must match exactly once; a miss means upstream moved the code and the script fails
# rather than build an app that might still phone home.
set -euo pipefail

ROOT="$(cd "${1:?usage: harden-ios.sh <source-root>}" && pwd)"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/apps/mobile"
export TEAM_ID="${IOS_TEAM_ID:-5JQ6VLY2L2}"

edit() { # edit <file> <perl substitution, run on the whole file, must die on a miss>
  EXPR="$2" perl -0pi -e 'eval $ENV{EXPR}; die "harden-ios: $@" if $@' "$1"
}

# --- Stubs: Clerk and expo-observe resolve to inert modules -----------------------
mkdir -p "$APP/src/privacy"
cp "$HERE/ios-privacy/clerk.tsx" "$HERE/ios-privacy/clerk-token-cache.ts" \
  "$HERE/ios-privacy/clerk-native-components.tsx" "$HERE/ios-privacy/expo-observe.ts" \
  "$APP/src/privacy/"
cp "$HERE/ios-privacy/observe.ts" "$APP/src/features/observability/observe.ts"

edit "$APP/metro.config.js" '
  s{\n(async function writeFileIfChanged)}{
// Privacy build: Connect and crash reporting resolve to inert stubs (src/privacy).
const privacyStubs = {
  "\@clerk/expo": "clerk.tsx",
  "\@clerk/expo/token-cache": "clerk-token-cache.ts",
  "\@clerk/expo/native-components": "clerk-native-components.tsx",
  "expo-observe": "expo-observe.ts",
};
const upstreamResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) =>
  privacyStubs[moduleName]
    ? { type: "sourceFile", filePath: path.join(__dirname, "src", "privacy", privacyStubs[moduleName]) }
    : (upstreamResolveRequest ?? context.resolveRequest)(context, moduleName, platform);

$1} or die "metro writeFileIfChanged not found\n";'

# Native modules of the stubbed packages are not linked into the app at all.
/usr/bin/python3 -I - "$APP/package.json" <<'PY'
import json, sys
path = sys.argv[1]
pkg = json.load(open(path))
stubbed = ["@clerk/expo", "@clerk/expo-native-components", "expo-observe"]
autolinking = pkg.setdefault("expo", {}).setdefault("autolinking", {})
# A platform's own exclude list replaces the shared one, so each gets the stubbed packages.
for section in (autolinking, autolinking.setdefault("ios", {}), autolinking.setdefault("android", {})):
    section["exclude"] = sorted(set(section.get("exclude", [])) | set(stubbed))
open(path, "w").write(json.dumps(pkg, indent=2) + "\n")
PY

edit "$APP/src/components/RenderErrorBoundary.tsx" '
  s{import \{ Observe \} from "expo-observe";\n}{} or die "boundary import not found\n";
  s{\n\s*// A caught render error never reaches Observe.s global handler\.\n\s*Observe\.reportError\(error\);}{} or die "boundary report not found\n";'

# --- Cloud config: constant-null, whatever the build environment holds ---------------
edit "$APP/src/features/cloud/publicConfig.ts" '
  s{export function resolveCloudPublicConfig\(extra: ExpoExtra = Constants\.expoConfig\?\.extra\)}{function upstreamResolveCloudPublicConfig(extra: ExpoExtra = Constants.expoConfig?.extra)} or die "resolveCloudPublicConfig not found\n";
  $_ .= q{
// Privacy build: no Clerk, relay or trace config, ever.
export function resolveCloudPublicConfig(_extra?: ExpoExtra): CloudPublicConfig {
  void upstreamResolveCloudPublicConfig;
  return {
    clerk: { publishableKey: null, jwtTemplate: null },
    relay: { url: null },
    observability: { tracesUrl: null, tracesDataset: null, tracesToken: null },
  };
}
};'

# --- Favicons: no third-party lookups -----------------------------------------------------
# Google's favicon service would learn every host the user opens; GitHub's icons come from its CDN.
# Pages keep their own /favicon.ico.
edit "$ROOT/packages/shared/src/favicon.ts" '
  s{\n  "github\.com": \{\n    light: "https://github\.githubassets\.com/favicons/favicon\.svg",\n    dark: "https://github\.githubassets\.com/favicons/favicon-dark\.svg",\n  \},}{} or die "GitHub favicons not found\n";
  s{return `https://www\.google\.com/s2/favicons\?domain=\$\{encodeURIComponent\(url\.hostname\)\}&sz=\$\{size\}`;}{void size;\n    return null;} or die "Google favicon service not found\n";'

# --- App config: identity, updates, domains, Clerk plugin, push, extra -------------------
edit "$APP/app.config.ts" '
  s{^(import type \{ ExpoConfig \} from "expo/config";\n)}{$1import { withEntitlementsPlist } from "expo/config-plugins";\n} or die "ExpoConfig import not found\n";
  s{\n(const config: ExpoConfig = \{)}{
// Privacy build: no relay, so no remote push. Listed first because mods run in reverse order.
const withoutRemotePush = (config: ExpoConfig) =>
  withEntitlementsPlist(config, (mod) => {
    delete mod.modResults["aps-environment"];
    return mod;
  });

$1} or die "config object not found\n";
  s{(\n  plugins: \[\n)}{$1    withoutRemotePush,\n} or die "plugins list not found\n";
  s{scheme: "t3code",}{scheme: "t3code-private",} or die "production scheme not found\n";
  s{iosBundleIdentifier: "com\.t3tools\.t3code",}{iosBundleIdentifier: "local.t3code.private",} or die "production bundle id not found\n";
  s{androidPackage: "com\.t3tools\.t3code",}{androidPackage: "local.t3code.private",} or die "production package not found\n";
  s{relyingParty: "clerk\.t3\.codes"}{relyingParty: ""}g or die "relying party not found\n";
  s{enabled: repoEnv\.T3CODE_MOBILE_UPDATES_ENABLED !== "0",\n\s*url: "https://u\.expo\.dev/[^"]*",\n\s*checkAutomatically: "ON_LOAD",}{enabled: false,\n    checkAutomatically: "NEVER",} or die "updates block not found\n";
  s{appleTeamId: "[A-Z0-9]+",}{appleTeamId: "$ENV{TEAM_ID}",} or die "team id not found\n";
  s{associatedDomains: \[.*?\],}{associatedDomains: [],}s or die "associated domains not found\n";
  s{\n    intentFilters: \[\n.*?\n    \],}{}s or die "intent filters not found\n";
  s{\n\s*// Gate Clerk here:[^\n]*\n\s*\["\@clerk/expo",[^\n]*\],}{} or die "Clerk plugin not found\n";
  s{enablePushNotifications: true,}{enablePushNotifications: false,} or die "widget push not found\n";
  s{url: repoEnv\.T3CODE_RELAY_URL \?\? null,}{url: null,} or die "relay url not found\n";
  s{publishableKey: repoEnv\.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY \?\? null,}{publishableKey: null,} or die "Clerk key not found\n";
  s{jwtTemplate: repoEnv\.EXPO_PUBLIC_CLERK_JWT_TEMPLATE \?\? null,}{jwtTemplate: null,} or die "Clerk template not found\n";
  s{tracesUrl: repoEnv\.EXPO_PUBLIC_OTLP_TRACES_URL \?\? "https://api\.axiom\.co/v1/traces",}{tracesUrl: null,} or die "traces url not found\n";
  s{tracesDataset: repoEnv\.EXPO_PUBLIC_OTLP_TRACES_DATASET \?\? null,}{tracesDataset: null,} or die "traces dataset not found\n";
  s{tracesToken: repoEnv\.EXPO_PUBLIC_OTLP_TRACES_TOKEN \?\? null,}{tracesToken: null,} or die "traces token not found\n";
  s{\n\s*projectId: "[0-9a-f-]+",}{} or die "EAS project not found\n";
  s{\n  owner: "pingdotgg",}{} or die "owner not found\n";
  # The team profile for the share extension carries no App Group, so iOS gets no share extension.
  s{\.\.\.\(isIosPersonalTeamBuild\s*\?\s*\[sharingPlugin\]\s*:\s*\["\./plugins/withShareExtensionDisplayName\.cjs", sharingPlugin\]\),}{sharingPlugin,} or die "sharing plugin entry not found\n";
  s{enabled: !isIosPersonalTeamBuild,\n(\s*extensionBundleIdentifier)}{enabled: false,\n$1} or die "sharing ios switch not found\n";'

echo "harden-ios: $APP hardened (team $TEAM_ID)"
