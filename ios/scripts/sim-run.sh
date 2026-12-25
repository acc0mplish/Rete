#!/bin/bash
# 开发用：编译、装到模拟器上、启动（默认服务器 127.0.0.1:4433，见 docs/ios.zh-CN.md 的“测试”）
set -euo pipefail
IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(cd "$IOS_DIR/.." && pwd)"
cd "$IOS_DIR"
SIM="${SIM:-iPhone 18 Pro}"
export PATH="$HOME/.cargo/bin:$PATH"

# Optional white-label build plan (same single source as build-ipa.sh). Unset
# keeps the base bundle id and defaults from project.yml.
WL_ARGS=()
PLAN_SERVER=""
BUNDLE_ID="app.airhand.ios"
PLAN="${AIRHAND_WHITE_LABEL_PLAN:-}"
if [ -n "$PLAN" ]; then
  HELPER="$REPO_ROOT/scripts/mobile/white-label-config.mjs"
  PLAN_SERVER="$(node "$HELPER" value --plan "$PLAN" --field defaultServer)"
  BUNDLE_ID="$(node "$HELPER" value --plan "$PLAN" --field iosBundleId)"
  WL_CONFIG="$(node "$HELPER" xcode-args --plan "$PLAN" --stage-root "$IOS_DIR")"
  while IFS= read -r line; do
    [ -n "$line" ] && WL_ARGS+=("$line")
  done <<< "$WL_CONFIG"
fi

XCODEGEN="$(command -v xcodegen || echo "$HOME/airhand-ios-setup/xcodegen/bin/xcodegen")"
"$XCODEGEN" generate >/dev/null
xcodebuild -project Airhand.xcodeproj -scheme Airhand -configuration Debug -sdk iphonesimulator \
  -destination "platform=iOS Simulator,name=$SIM" -derivedDataPath build/dd \
  AIRHAND_SERVER="${AIRHAND_SERVER:-${PLAN_SERVER:-127.0.0.1:4433}}" \
  ${WL_ARGS[@]+"${WL_ARGS[@]}"} build 2>&1 | grep -E "error:|BUILD (SUCCEEDED|FAILED)"
xcrun simctl boot "$SIM" 2>/dev/null || true
xcrun simctl terminate "$SIM" "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl install "$SIM" build/dd/Build/Products/Debug-iphonesimulator/Airhand.app
xcrun simctl launch "$SIM" "$BUNDLE_ID" "$@"
