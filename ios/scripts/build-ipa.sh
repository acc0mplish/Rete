#!/bin/bash
# Build Rete.ipa (Release, device arm64). See docs/ios.md "Building".
#
# Signed build (release default, also used locally):
#   TEAM_ID=<team> RETE_SERVER=relay.example.com:7383 RETE_SERVER_FP=<fingerprint> \
#     EXPORT_METHOD=app-store-connect ios/scripts/build-ipa.sh
#
# When TEAM_ID is set, build/Rete.ipa is a signed IPA exported by xcodebuild.
# Manual signing (used by release CI) is selected when any of
# RETE_IOS_SIGNING_CERTIFICATE_BASE64 / RETE_IOS_PROVISIONING_PROFILE_* is set;
# it requires RETE_IOS_SIGNING_IDENTITY, the app and broadcast provisioning
# profiles (base64 or file paths), and optionally a signing certificate .p12.
# Without manual inputs, TEAM_ID uses Xcode automatic signing (requires a
# signed-in Xcode account for -allowProvisioningUpdates).
#
# Local unsigned build (no TEAM_ID, not release): ad-hoc signed IPA with App
# Group entitlements, to be re-signed with Sideloadly / AltStore / your own
# certificate before installing on a device.
# Release CI sets RETE_IOS_REQUIRE_SIGNING=1 so missing credentials fail
# instead of silently publishing an unsigned IPA.
set -euo pipefail
IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(cd "$IOS_DIR/.." && pwd)"
cd "$IOS_DIR"
export PATH="$HOME/.cargo/bin:$PATH"

# Platform identity (base client/build-identity.json or optional white-label
# build plan): one source for bundle id, display name, default server, update
# metadata and branding assets (see scripts/mobile/README.md).
HELPER="$REPO_ROOT/scripts/mobile/white-label-config.mjs"
run_identity_helper() {
  local output
  if ! output="$(node "$HELPER" "$@")"; then
    echo "platform identity resolution failed: node $HELPER $*" >&2
    exit 1
  fi
  if [[ ! "$output" =~ [^[:space:]] ]]; then
    echo "platform identity resolution produced empty output: node $HELPER $*" >&2
    exit 1
  fi
  printf '%s\n' "$output"
}
IDENTITY_ARGS=()
WHITE_LABEL_PLAN="${RETE_WHITE_LABEL_PLAN:-}"
if [ -n "$WHITE_LABEL_PLAN" ]; then
  IDENTITY_ARGS+=(--plan "$WHITE_LABEL_PLAN")
fi
BUILD_IDENTITY_VALUE="${RETE_BUILD_IDENTITY:-}"
if [ -n "$BUILD_IDENTITY_VALUE" ]; then
  IDENTITY_ARGS+=(--base-identity "$BUILD_IDENTITY_VALUE")
fi
IDENTITY_SERVER="$(run_identity_helper value ${IDENTITY_ARGS[@]+"${IDENTITY_ARGS[@]}"} --field defaultServer)"
WL_ARGS=()
WL_CONFIG="$(run_identity_helper xcode-args ${IDENTITY_ARGS[@]+"${IDENTITY_ARGS[@]}"} --stage-root "$IOS_DIR")"
while IFS= read -r line; do
  [ -n "$line" ] || continue
  if [[ ! "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
    echo "platform identity resolver returned invalid xcodebuild setting: $line" >&2
    exit 1
  fi
  WL_ARGS+=("$line")
done <<< "$WL_CONFIG"

resolve_identity_setting() {
  printf '%s\n' "$WL_CONFIG" | sed -n "s/^$1=//p" | head -n 1
}
BUNDLE_ID="$(resolve_identity_setting RETE_BUNDLE_ID)"
if [ -z "$BUNDLE_ID" ]; then
  echo "error: platform identity resolver did not provide RETE_BUNDLE_ID" >&2
  exit 1
fi
APP_GROUP="${RETE_IOS_APP_GROUP:-group.$BUNDLE_ID}"
BROADCAST_BUNDLE_ID="$BUNDLE_ID.broadcast"

XCODEGEN="$(command -v xcodegen || echo "$HOME/rete-ios-setup/xcodegen/bin/xcodegen")"
"$XCODEGEN" generate >/dev/null

SERVER="${RETE_SERVER:-$IDENTITY_SERVER}"
FP="${RETE_SERVER_FP:-}"
# GitHub repository (owner/repo) used for update checks: release workflow sets
# it to the repository itself; unset disables update checks.
UPDATE_REPO="${RETE_UPDATE_REPO:-}"
[ -z "$SERVER" ] && echo "Note: RETE_SERVER is not set; configure the server in Settings after installing." >&2

REQUIRE_SIGNING="${RETE_IOS_REQUIRE_SIGNING:-0}"
TEAM="${TEAM_ID:-${RETE_IOS_TEAM_ID:-}}"

run_xcode_step() {
  local log="$1"
  shift
  mkdir -p "$(dirname "$log")"
  if "$@" >"$log" 2>&1; then
    grep -E "error:|ARCHIVE SUCCEEDED|EXPORT SUCCEEDED|BUILD SUCCEEDED" "$log" || true
  else
    grep -E "error:|ARCHIVE FAILED|EXPORT FAILED|BUILD FAILED" "$log" >&2 || true
    tail -n 120 "$log" >&2
    return 1
  fi
}

xml_escape() {
  printf '%s' "$1" | sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g' \
    -e "s/'/\&apos;/g"
}

if [ -z "$TEAM" ]; then
  if [ "$REQUIRE_SIGNING" = "1" ]; then
    echo "error: iOS release signing credentials are missing: set RETE_IOS_TEAM_ID (or TEAM_ID)" >&2
    exit 1
  fi
  echo "Building an unsigned (ad-hoc) IPA; set TEAM_ID to export a signed IPA." >&2
  scripts/build-rust.sh iphoneos release
  rm -rf build/dd-release build/Payload build/Rete.ipa
  run_xcode_step build/xcode-unsigned.log \
    xcodebuild -project Rete.xcodeproj -scheme Rete -configuration Release -sdk iphoneos \
      -destination 'generic/platform=iOS' -derivedDataPath build/dd-release \
      CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
      RETE_SERVER="$SERVER" RETE_SERVER_FP="$FP" RETE_UPDATE_REPO="$UPDATE_REPO" \
      ${WL_ARGS[@]+"${WL_ARGS[@]}"} build

  APP=build/dd-release/Build/Products/Release-iphoneos/Rete.app
  mkdir -p build/Payload
  cp -R "$APP" build/Payload/
  APP=build/Payload/Rete.app
  # Ad-hoc sign with the App Group entitlements so re-signing tools can grant
  # the same group to the app and broadcast extension.
  codesign --force --sign - --entitlements Broadcast/Broadcast.entitlements "$APP/PlugIns/ReteBroadcast.appex"
  codesign --force --sign - --entitlements Rete/Rete.entitlements "$APP"
  (cd build && zip -qry Rete.ipa Payload)
  rm -rf build/Payload
  echo "Generated: $(pwd)/build/Rete.ipa (unsigned; re-sign before installing)"
  exit 0
fi

METHOD="${EXPORT_METHOD:-${RETE_IOS_EXPORT_METHOD:-development}}"
case "$METHOD" in
  development|ad-hoc|app-store-connect|enterprise) ;;
  *)
    echo "error: invalid iOS export method: $METHOD (expected development, ad-hoc, app-store-connect or enterprise)" >&2
    exit 1
    ;;
esac

CERT_B64="${RETE_IOS_SIGNING_CERTIFICATE_BASE64:-}"
PROFILE_APP_SRC="${RETE_IOS_PROVISIONING_PROFILE_APP_BASE64:-${RETE_IOS_PROVISIONING_PROFILE_APP:-}}"
PROFILE_BROADCAST_SRC="${RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64:-${RETE_IOS_PROVISIONING_PROFILE_BROADCAST:-}}"
SIGNING_IDENTITY="${RETE_IOS_SIGNING_IDENTITY:-}"
SIGNING_MODE="${RETE_IOS_SIGNING_MODE:-}"
if [ -z "$SIGNING_MODE" ]; then
  if [ -n "$CERT_B64" ] || [ -n "$PROFILE_APP_SRC" ] || [ -n "$PROFILE_BROADCAST_SRC" ]; then
    SIGNING_MODE=manual
  else
    SIGNING_MODE=automatic
  fi
fi
case "$SIGNING_MODE" in
  manual|automatic) ;;
  *) echo "error: RETE_IOS_SIGNING_MODE must be manual or automatic (got: $SIGNING_MODE)" >&2; exit 1 ;;
esac
if [ "$REQUIRE_SIGNING" = "1" ] && [ "$SIGNING_MODE" != "manual" ]; then
  echo "error: release iOS signing requires manual signing secrets (certificate + app/broadcast provisioning profiles); refusing automatic fallback" >&2
  exit 1
fi

if [ "$SIGNING_MODE" = "manual" ]; then
  [ -n "$SIGNING_IDENTITY" ] || { echo "error: RETE_IOS_SIGNING_IDENTITY is required for manual iOS signing" >&2; exit 1; }
  [ -n "$PROFILE_APP_SRC" ] || { echo "error: RETE_IOS_PROVISIONING_PROFILE_APP_BASE64 or RETE_IOS_PROVISIONING_PROFILE_APP is required" >&2; exit 1; }
  [ -n "$PROFILE_BROADCAST_SRC" ] || { echo "error: RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64 or RETE_IOS_PROVISIONING_PROFILE_BROADCAST is required" >&2; exit 1; }
  ENV_FILE="$IOS_DIR/build/signing/signing.env"
  rm -f "$ENV_FILE"
  TEAM_ID="$TEAM" RETE_BUNDLE_ID="$BUNDLE_ID" RETE_IOS_APP_GROUP="$APP_GROUP" \
    RETE_IOS_SIGNING_IDENTITY="$SIGNING_IDENTITY" \
    "$IOS_DIR/scripts/configure-signing.sh" "$ENV_FILE"
  # shellcheck disable=SC1090
  . "$ENV_FILE"
else
  if [ -z "$SIGNING_IDENTITY" ]; then
    case "$METHOD" in
      development) SIGNING_IDENTITY="Apple Development" ;;
      *) SIGNING_IDENTITY="Apple Distribution" ;;
    esac
  fi
  echo "Using Xcode automatic signing for team $TEAM with identity: $SIGNING_IDENTITY" >&2
fi

scripts/build-rust.sh iphoneos release

rm -rf build/Rete.xcarchive build/export build/Rete.ipa
mkdir -p build
ARCHIVE_ARGS=(
  -project Rete.xcodeproj -scheme Rete -configuration Release -sdk iphoneos
  -destination 'generic/platform=iOS' -archivePath build/Rete.xcarchive
  DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_IDENTITY="$SIGNING_IDENTITY"
  RETE_SERVER="$SERVER" RETE_SERVER_FP="$FP" RETE_UPDATE_REPO="$UPDATE_REPO"
  ${WL_ARGS[@]+"${WL_ARGS[@]}"}
)
if [ "$SIGNING_MODE" = "manual" ]; then
  ARCHIVE_ARGS+=(
    CODE_SIGN_STYLE=Manual
    RETE_IOS_APP_PROFILE_SPECIFIER="$IOS_APP_PROFILE_UUID"
    RETE_IOS_BROADCAST_PROFILE_SPECIFIER="$IOS_BROADCAST_PROFILE_UUID"
  )
  if [ -n "${IOS_SIGNING_KEYCHAIN:-}" ]; then
    ARCHIVE_ARGS+=("OTHER_CODE_SIGN_FLAGS=--keychain $IOS_SIGNING_KEYCHAIN")
  fi
else
  ARCHIVE_ARGS+=(
    CODE_SIGN_STYLE=Automatic
    RETE_IOS_APP_PROFILE_SPECIFIER=""
    RETE_IOS_BROADCAST_PROFILE_SPECIFIER=""
    -allowProvisioningUpdates
  )
fi
run_xcode_step build/xcode-archive.log xcodebuild "${ARCHIVE_ARGS[@]}" archive

if [ "$SIGNING_MODE" = "manual" ]; then
  SIGNING_STYLE=manual
else
  SIGNING_STYLE=automatic
fi
cat > build/ExportOptions.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>$(xml_escape "$METHOD")</string>
  <key>teamID</key><string>$(xml_escape "$TEAM")</string>
  <key>signingStyle</key><string>$SIGNING_STYLE</string>
EOF
if [ "$SIGNING_MODE" = "manual" ]; then
  cat >> build/ExportOptions.plist <<EOF
  <key>signingCertificate</key><string>$(xml_escape "$SIGNING_IDENTITY")</string>
  <key>provisioningProfiles</key><dict>
    <key>$(xml_escape "$IOS_APP_BUNDLE_ID")</key><string>$(xml_escape "$IOS_APP_PROFILE_UUID")</string>
    <key>$(xml_escape "$IOS_BROADCAST_BUNDLE_ID")</key><string>$(xml_escape "$IOS_BROADCAST_PROFILE_UUID")</string>
  </dict>
EOF
fi
cat >> build/ExportOptions.plist <<'EOF'
</dict></plist>
EOF

EXPORT_ARGS=(
  -exportArchive -archivePath build/Rete.xcarchive -exportPath build/export
  -exportOptionsPlist build/ExportOptions.plist
)
if [ "$SIGNING_MODE" = "automatic" ]; then
  EXPORT_ARGS+=(-allowProvisioningUpdates)
fi
run_xcode_step build/xcode-export.log xcodebuild "${EXPORT_ARGS[@]}"

[ -f build/export/Rete.ipa ] || { echo "error: xcodebuild did not produce build/export/Rete.ipa" >&2; exit 1; }
cp build/export/Rete.ipa build/Rete.ipa

python3 "$IOS_DIR/scripts/verify_signed_ipa.py" \
  --ipa build/Rete.ipa \
  --team-id "$TEAM" \
  --signing-identity "$SIGNING_IDENTITY" \
  --app-bundle-id "$BUNDLE_ID" \
  --broadcast-bundle-id "$BROADCAST_BUNDLE_ID" \
  --app-group "$APP_GROUP"

echo "Generated: $(pwd)/build/Rete.ipa (signed; export method: $METHOD)"
