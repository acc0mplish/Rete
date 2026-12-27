#!/bin/bash
# Sign a macOS .app with a Developer ID Application identity, package a dmg,
# notarize and staple both artifacts, and verify the release requirements.
#
# Signing order: nested Mach-O helpers/dylibs first, embedded bundles/frameworks
# next, then the app bundle with Hardened Runtime and its entitlements, then the
# dmg. The app is notarized and stapled before the dmg is created so the dmg
# contains the stapled app; the dmg is then signed, notarized and stapled too.
#
# Required environment/secrets (or flags where noted):
#   RETE_MACOS_SIGNING_IDENTITY (or --identity)
#   Notary credentials, one of:
#     RETE_NOTARY_KEYCHAIN_PROFILE
#     RETE_NOTARY_KEY_P8_BASE64 (or RETE_NOTARY_KEY_P8_PATH) +
#       RETE_NOTARY_KEY_ID + RETE_NOTARY_ISSUER_ID
#     RETE_NOTARY_APPLE_ID + RETE_NOTARY_PASSWORD + RETE_NOTARY_TEAM_ID
# Optional:
#   RETE_MACOS_KEYCHAIN (or --keychain) from macos-keychain.sh
#   RETE_MACOS_ENTITLEMENTS (or --entitlements)
#
# Usage:
#   macos-sign-notarize.sh --app path/Rete.app --dmg dist/Rete.dmg \
#     [--entitlements client/src-tauri/Entitlements.plist] \
#     [--identity "Developer ID Application: ..."] [--keychain PATH] \
#     [--skip-notarize]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP=""
DMG=""
ENTITLEMENTS="${RETE_MACOS_ENTITLEMENTS:-$REPO_ROOT/client/src-tauri/Entitlements.plist}"
IDENTITY="${RETE_MACOS_SIGNING_IDENTITY:-${APPLE_SIGNING_IDENTITY:-}}"
KEYCHAIN="${RETE_MACOS_KEYCHAIN:-}"
SKIP_NOTARIZE=0

usage() {
  cat <<'EOF'
Usage: macos-sign-notarize.sh --app <path.app> --dmg <path.dmg> [options]
  --entitlements <plist>   Hardened Runtime entitlements (default: client/src-tauri/Entitlements.plist)
  --identity <identity>    Developer ID Application identity
  --keychain <path>        Temporary keychain created by macos-keychain.sh
  --skip-notarize          Sign and verify only (local smoke checks; not used by release CI)
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --app)
      [ "$#" -ge 2 ] || die "--app requires a value"
      APP="$2"
      shift 2
      ;;
    --dmg)
      [ "$#" -ge 2 ] || die "--dmg requires a value"
      DMG="$2"
      shift 2
      ;;
    --entitlements)
      [ "$#" -ge 2 ] || die "--entitlements requires a value"
      ENTITLEMENTS="$2"
      shift 2
      ;;
    --identity)
      [ "$#" -ge 2 ] || die "--identity requires a value"
      IDENTITY="$2"
      shift 2
      ;;
    --keychain)
      [ "$#" -ge 2 ] || die "--keychain requires a value"
      KEYCHAIN="$2"
      shift 2
      ;;
    --skip-notarize)
      SKIP_NOTARIZE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

[ -n "$APP" ] || die "--app is required"
[ -n "$DMG" ] || die "--dmg is required"

if [ -z "$IDENTITY" ]; then
  die "Developer ID signing identity is required (RETE_MACOS_SIGNING_IDENTITY or --identity)"
fi
if [ "$IDENTITY" = "-" ]; then
  die "ad-hoc identity \"-\" is not allowed for release signing; set a Developer ID Application identity"
fi
case "$IDENTITY" in
  "Developer ID Application:"*) ;;
  *) die "identity must be a Developer ID Application certificate (got: $IDENTITY)" ;;
esac

[ -f "$ENTITLEMENTS" ] || die "entitlements file not found: $ENTITLEMENTS"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rete-macos-sign.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

NOTARY_ARGS=()
setup_notary() {
  if [ -n "${RETE_NOTARY_KEYCHAIN_PROFILE:-}" ]; then
    NOTARY_ARGS=(--keychain-profile "$RETE_NOTARY_KEYCHAIN_PROFILE")
    return
  fi
  local key_file=""
  if [ -n "${RETE_NOTARY_KEY_P8_BASE64:-}" ] || [ -n "${RETE_NOTARY_KEY_P8_PATH:-}" ]; then
    if [ -n "${RETE_NOTARY_KEY_P8_BASE64:-}" ]; then
      key_file="$WORK_DIR/notary-key.p8"
      printf '%s' "$RETE_NOTARY_KEY_P8_BASE64" | tr -d '\r\n' | openssl base64 -d -A -out "$key_file"
      chmod 600 "$key_file"
    else
      key_file="$RETE_NOTARY_KEY_P8_PATH"
      [ -f "$key_file" ] || die "RETE_NOTARY_KEY_P8_PATH not found: $key_file"
    fi
    [ -n "${RETE_NOTARY_KEY_ID:-}" ] || die "RETE_NOTARY_KEY_ID is required with an API key"
    [ -n "${RETE_NOTARY_ISSUER_ID:-}" ] || die "RETE_NOTARY_ISSUER_ID is required with an API key"
    NOTARY_ARGS=(--key "$key_file" --key-id "$RETE_NOTARY_KEY_ID" --issuer "$RETE_NOTARY_ISSUER_ID")
    return
  fi
  if [ -n "${RETE_NOTARY_APPLE_ID:-}" ] || [ -n "${RETE_NOTARY_PASSWORD:-}" ] || [ -n "${RETE_NOTARY_TEAM_ID:-}" ]; then
    [ -n "${RETE_NOTARY_APPLE_ID:-}" ] || die "RETE_NOTARY_APPLE_ID is required for Apple ID notarization"
    [ -n "${RETE_NOTARY_PASSWORD:-}" ] || die "RETE_NOTARY_PASSWORD is required for Apple ID notarization"
    [ -n "${RETE_NOTARY_TEAM_ID:-}" ] || die "RETE_NOTARY_TEAM_ID is required for Apple ID notarization"
    NOTARY_ARGS=(--apple-id "$RETE_NOTARY_APPLE_ID" --password "$RETE_NOTARY_PASSWORD" --team-id "$RETE_NOTARY_TEAM_ID")
    return
  fi
  die "notary credentials are missing: set RETE_NOTARY_KEY_P8_BASE64, RETE_NOTARY_KEY_ID and RETE_NOTARY_ISSUER_ID, or RETE_NOTARY_APPLE_ID, RETE_NOTARY_PASSWORD and RETE_NOTARY_TEAM_ID (or RETE_NOTARY_KEYCHAIN_PROFILE)"
}

if [ "$SKIP_NOTARIZE" -ne 1 ]; then
  setup_notary
fi

[ -d "$APP" ] || die "app bundle not found: $APP"
case "$APP" in
  *.app) ;;
  *) die "--app must point to a .app bundle: $APP" ;;
esac

KC_ARGS=()
if [ -n "$KEYCHAIN" ]; then
  [ -f "$KEYCHAIN" ] || die "keychain not found: $KEYCHAIN"
  KC_ARGS=(--keychain "$KEYCHAIN")
fi

MAIN_EXE="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist" 2>/dev/null || true)"
if [ -z "$MAIN_EXE" ]; then
  MAIN_EXE="$(basename "$APP" .app)"
fi

sign_path() {
  local target="$1"
  shift
  codesign --force --sign "$IDENTITY" --options runtime --timestamp \
    "${KC_ARGS[@]+"${KC_ARGS[@]}"}" "$@" "$target"
}

echo "Signing nested code (deepest first) with: $IDENTITY"
# 1. Loose Mach-O executables, dylibs and embedded framework binaries.
while IFS= read -r path; do
  [ -n "$path" ] || continue
  if file -b "$path" | grep -q 'Mach-O'; then
    sign_path "$path"
  fi
done < <(
  find "$APP" -type f ! -path "$APP/Contents/MacOS/$MAIN_EXE" -print \
    | awk -F/ '{print NF "\t" $0}' | sort -rn | cut -f2-
)

# 2. Embedded bundles (frameworks, XPC services, helpers, extensions, login items).
while IFS= read -r path; do
  [ -n "$path" ] || continue
  sign_path "$path"
done < <(
  find "$APP" -mindepth 1 \( \
      -name '*.framework' -o -name '*.xpc' -o -name '*.appex' \
      -o -name '*.app' -o -name '*.bundle' -o -name '*.plugin' \) -print \
    | awk -F/ '{print NF "\t" $0}' | sort -rn | cut -f2-
)

# 3. The app bundle itself, with Hardened Runtime and its entitlements.
codesign --force --sign "$IDENTITY" --options runtime --timestamp \
  --entitlements "$ENTITLEMENTS" "${KC_ARGS[@]+"${KC_ARGS[@]}"}" "$APP"

python3 "$REPO_ROOT/scripts/signing/verify_macos_bundle.py" \
  --app "$APP" --identity "$IDENTITY" --entitlements "$ENTITLEMENTS" \
  --skip-spctl --skip-stapler

submit_for_notarization() {
  local artifact="$1"
  local label="$2"
  local result="$WORK_DIR/notary-$label.json"
  echo "Submitting $label for notarization: $artifact"
  if ! xcrun notarytool submit "$artifact" "${NOTARY_ARGS[@]}" --wait --output-format json >"$result"; then
    cat "$result" >&2 || true
    die "notarytool submit failed for $label"
  fi
  cat "$result"
  local status
  status="$(tr -d '\n\r' <"$result" | sed -n 's/.*"status"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  if [ "$status" != "Accepted" ]; then
    local submission_id
    submission_id="$(tr -d '\n\r' <"$result" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
    if [ -n "$submission_id" ]; then
      echo "Notarization log for submission $submission_id:" >&2
      xcrun notarytool log "$submission_id" "${NOTARY_ARGS[@]}" >&2 || true
    fi
    die "notarization was not accepted for $label (status: ${status:-unknown})"
  fi
}

if [ "$SKIP_NOTARIZE" -ne 1 ]; then
  # 4. Notarize the app (zipped) and staple the ticket to the app bundle.
  ditto -c -k --keepParent "$APP" "$WORK_DIR/app.zip"
  submit_for_notarization "$WORK_DIR/app.zip" "app"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
fi

# 5. Create the dmg from the (stapled, when notarized) app, sign it, then
# notarize and staple it for release builds.
mkdir -p "$(dirname "$DMG")"
STAGE_DIR="$WORK_DIR/dmg"
mkdir -p "$STAGE_DIR"
ditto "$APP" "$STAGE_DIR/$(basename "$APP")"
ln -s /Applications "$STAGE_DIR/Applications"
hdiutil create -volname "$(basename "$APP" .app)" -srcfolder "$STAGE_DIR" \
  -ov -format UDZO "$DMG" >/dev/null
codesign --force --sign "$IDENTITY" --timestamp "${KC_ARGS[@]+"${KC_ARGS[@]}"}" "$DMG"
if [ "$SKIP_NOTARIZE" -ne 1 ]; then
  submit_for_notarization "$DMG" "dmg"
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
else
  echo "Skipping notarization and stapling (--skip-notarize)"
fi

# 6. Release validation: codesign, spctl, stapler and entitlement checks.
VERIFY_ARGS=(--app "$APP" --dmg "$DMG" --identity "$IDENTITY" --entitlements "$ENTITLEMENTS")
if [ "$SKIP_NOTARIZE" -eq 1 ]; then
  VERIFY_ARGS+=(--skip-spctl --skip-stapler)
fi
python3 "$REPO_ROOT/scripts/signing/verify_macos_bundle.py" "${VERIFY_ARGS[@]}"

echo "Signed and verified app: $APP"
echo "Signed and verified dmg: $DMG"
