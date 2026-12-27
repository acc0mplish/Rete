#!/bin/bash
# 编译 Rete.ipa（Release，真机 arm64），见 docs/ios.zh-CN.md 的“构建”。
#
#   RETE_SERVER=relay.example.com:4433 RETE_SERVER_FP=<指纹> ios/scripts/build-ipa.sh
#
# 不设 TEAM_ID：生成没有正式签名的 build/Rete.ipa（只做了 ad-hoc 签名，带着 App Group 等权限），
#   用 Sideloadly / AltStore 之类的工具，或者 `codesign`、企业证书重新签名之后才能装到手机上；
# 设了 TEAM_ID（Apple 开发者账号的团队 ID，Xcode 里登录过这个账号）：用 Xcode 自动签名，
#   EXPORT_METHOD 选 development（默认）/ ad-hoc / app-store-connect / enterprise，生成签好名、能直接安装的 build/export/Rete.ipa。
set -euo pipefail
IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(cd "$IOS_DIR/.." && pwd)"
cd "$IOS_DIR"
# xcodebuild's output is filtered down to errors and results. stderr is merged
# in because Xcode emits many unrelated [MT] lines there; real errors contain
# "error:".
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

XCODEGEN="$(command -v xcodegen || echo "$HOME/rete-ios-setup/xcodegen/bin/xcodegen")"
"$XCODEGEN" generate >/dev/null

SERVER="${RETE_SERVER:-$IDENTITY_SERVER}"
FP="${RETE_SERVER_FP:-}"
# GitHub repository (owner/repo) used for update checks: release workflow sets
# it to the repository itself; unset disables update checks.
UPDATE_REPO="${RETE_UPDATE_REPO:-}"
[ -z "$SERVER" ] && echo "提示：没有设置 RETE_SERVER，安装后要在“设置”里填服务器地址" >&2

# Rust 核心（真机）
scripts/build-rust.sh iphoneos release

if [ -n "${TEAM_ID:-}" ]; then
  METHOD="${EXPORT_METHOD:-development}"
  rm -rf build/Rete.xcarchive build/export
  xcodebuild -project Rete.xcodeproj -scheme Rete -configuration Release -sdk iphoneos \
    -destination 'generic/platform=iOS' -archivePath build/Rete.xcarchive \
    DEVELOPMENT_TEAM="$TEAM_ID" CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY="Apple Development" \
    RETE_SERVER="$SERVER" RETE_SERVER_FP="$FP" RETE_UPDATE_REPO="$UPDATE_REPO" \
    ${WL_ARGS[@]+"${WL_ARGS[@]}"} -allowProvisioningUpdates archive 2>&1 | grep -E "error:|ARCHIVE (SUCCEEDED|FAILED)"
  cat > build/ExportOptions.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>$METHOD</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
</dict></plist>
EOF
  xcodebuild -exportArchive -archivePath build/Rete.xcarchive -exportPath build/export \
    -exportOptionsPlist build/ExportOptions.plist -allowProvisioningUpdates 2>&1 | grep -E "error:|EXPORT (SUCCEEDED|FAILED)"
  echo "已生成：$(pwd)/build/export/Rete.ipa"
  exit 0
fi

rm -rf build/dd-release build/Payload build/Rete.ipa
xcodebuild -project Rete.xcodeproj -scheme Rete -configuration Release -sdk iphoneos \
  -destination 'generic/platform=iOS' -derivedDataPath build/dd-release \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  RETE_SERVER="$SERVER" RETE_SERVER_FP="$FP" RETE_UPDATE_REPO="$UPDATE_REPO" \
  ${WL_ARGS[@]+"${WL_ARGS[@]}"} build 2>&1 | grep -E "error:|BUILD (SUCCEEDED|FAILED)"

APP=build/dd-release/Build/Products/Release-iphoneos/Rete.app
mkdir -p build/Payload
cp -R "$APP" build/Payload/
APP=build/Payload/Rete.app
# ad-hoc 签名并写进权限（App Group）：重新签名的工具据此给扩展和 App 申请同一个 App Group
codesign --force --sign - --entitlements Broadcast/Broadcast.entitlements "$APP/PlugIns/ReteBroadcast.appex"
codesign --force --sign - --entitlements Rete/Rete.entitlements "$APP"
(cd build && zip -qry Rete.ipa Payload)
rm -rf build/Payload
echo "已生成：$(pwd)/build/Rete.ipa（未正式签名）"
