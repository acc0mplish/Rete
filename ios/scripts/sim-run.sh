#!/bin/bash
# 开发用：编译、装到模拟器上、启动（默认服务器 127.0.0.1:4433，见 docs/ios.zh-CN.md 的“测试”）
set -euo pipefail
IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(cd "$IOS_DIR/.." && pwd)"
cd "$IOS_DIR"
SIM="${SIM:-iPhone 18 Pro}"
export PATH="$HOME/.cargo/bin:$PATH"

# Platform identity (base client/build-identity.json or optional white-label
# build plan, same single source as build-ipa.sh); see scripts/mobile/README.md.
HELPER="$REPO_ROOT/scripts/mobile/white-label-config.mjs"
IDENTITY_ARGS=()
if [ -n "${AIRHAND_WHITE_LABEL_PLAN:-}" ]; then
  IDENTITY_ARGS+=(--plan "$AIRHAND_WHITE_LABEL_PLAN")
fi
if [ -n "${AIRHAND_BUILD_IDENTITY:-}" ]; then
  IDENTITY_ARGS+=(--base-identity "$AIRHAND_BUILD_IDENTITY")
fi
IDENTITY_SERVER="$(node "$HELPER" value ${IDENTITY_ARGS[@]+"${IDENTITY_ARGS[@]}"} --field defaultServer)"
BUNDLE_ID="$(node "$HELPER" value ${IDENTITY_ARGS[@]+"${IDENTITY_ARGS[@]}"} --field iosBundleId)"
WL_ARGS=()
WL_CONFIG="$(node "$HELPER" xcode-args ${IDENTITY_ARGS[@]+"${IDENTITY_ARGS[@]}"} --stage-root "$IOS_DIR")"
while IFS= read -r line; do
  [ -n "$line" ] && WL_ARGS+=("$line")
done <<< "$WL_CONFIG"

XCODEGEN="$(command -v xcodegen || echo "$HOME/airhand-ios-setup/xcodegen/bin/xcodegen")"
"$XCODEGEN" generate >/dev/null
xcodebuild -project Airhand.xcodeproj -scheme Airhand -configuration Debug -sdk iphonesimulator \
  -destination "platform=iOS Simulator,name=$SIM" -derivedDataPath build/dd \
  AIRHAND_SERVER="${AIRHAND_SERVER:-${IDENTITY_SERVER}}" \
  ${WL_ARGS[@]+"${WL_ARGS[@]}"} build 2>&1 | grep -E "error:|BUILD (SUCCEEDED|FAILED)"
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl install "$SIM" build/dd/Build/Products/Debug-iphonesimulator/Airhand.app
xcrun simctl launch "$SIM" "$BUNDLE_ID" "$@"
