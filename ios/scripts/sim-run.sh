#!/bin/bash
# Development: build, install on the simulator and launch (default server 127.0.0.1:7383, see docs/ios.md Testing).
set -euo pipefail
IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(cd "$IOS_DIR/.." && pwd)"
cd "$IOS_DIR"
SIM="${SIM:-iPhone 18 Pro}"
export PATH="$HOME/.cargo/bin:$PATH"

# Platform identity (base client/build-identity.json or optional white-label
# build plan, same single source as build-ipa.sh); see scripts/mobile/README.md.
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
BUNDLE_ID="$(run_identity_helper value ${IDENTITY_ARGS[@]+"${IDENTITY_ARGS[@]}"} --field iosBundleId)"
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

XCODEGEN="$(command -v xcodegen || echo "$HOME/rete-ios-setup/xcodegen/bin/xcodegen")"
"$XCODEGEN" generate >/dev/null
xcodebuild -project Rete.xcodeproj -scheme Rete -configuration Debug -sdk iphonesimulator \
  -destination "platform=iOS Simulator,name=$SIM" -derivedDataPath build/dd \
  RETE_SERVER="${RETE_SERVER:-${IDENTITY_SERVER}}" \
  ${WL_ARGS[@]+"${WL_ARGS[@]}"} build 2>&1 | grep -E "error:|BUILD (SUCCEEDED|FAILED)"
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl install "$SIM" build/dd/Build/Products/Debug-iphonesimulator/Rete.app
xcrun simctl launch "$SIM" "$BUNDLE_ID" "$@"
