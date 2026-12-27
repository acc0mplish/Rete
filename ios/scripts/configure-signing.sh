#!/bin/bash
# Prepare ephemeral Apple signing material for ios/scripts/build-ipa.sh.
#
# Inputs (all values come from CI secrets or the local environment; nothing is
# written into the repository):
#   TEAM_ID / RETE_IOS_TEAM_ID
#   RETE_BUNDLE_ID                       resolved app bundle id
#   RETE_IOS_APP_GROUP                   default group.<bundle-id>
#   RETE_IOS_SIGNING_IDENTITY           e.g. "Apple Distribution: Example Corp (TEAMID)"
#   RETE_IOS_SIGNING_CERTIFICATE_BASE64 .p12 base64 (optional when already in keychain)
#   RETE_IOS_SIGNING_CERTIFICATE_PASSWORD
#   RETE_IOS_PROVISIONING_PROFILE_APP_BASE64 or RETE_IOS_PROVISIONING_PROFILE_APP
#   RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64 or ..._BROADCAST
# Optional:
#   RETE_IOS_SIGNING_KEYCHAIN_PATH       temporary keychain path
#   RETE_IOS_PROVISIONING_PROFILE_DIR    profile install directory
#
# Outputs shell assignments to the file given as $1 (default
# build/signing/signing.env): IOS_SIGNING_KEYCHAIN, IOS_APP_PROFILE_UUID,
# IOS_BROADCAST_PROFILE_UUID, IOS_APP_BUNDLE_ID, IOS_BROADCAST_BUNDLE_ID,
# IOS_APP_GROUP.
set -euo pipefail

IOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$IOS_DIR/.." && pwd)"
ENV_FILE="${1:-$IOS_DIR/build/signing/signing.env}"

die() {
  echo "error: $*" >&2
  exit 1
}

TEAM="${TEAM_ID:-${RETE_IOS_TEAM_ID:-}}"
[ -n "$TEAM" ] || die "TEAM_ID (or RETE_IOS_TEAM_ID) is required for iOS signing"
BUNDLE_ID="${RETE_BUNDLE_ID:-}"
[ -n "$BUNDLE_ID" ] || die "RETE_BUNDLE_ID is required for iOS signing"
BROADCAST_BUNDLE_ID="$BUNDLE_ID.broadcast"
APP_GROUP="${RETE_IOS_APP_GROUP:-group.$BUNDLE_ID}"
IDENTITY="${RETE_IOS_SIGNING_IDENTITY:-}"
[ -n "$IDENTITY" ] || die "RETE_IOS_SIGNING_IDENTITY is required for manual iOS signing"
case "$IDENTITY" in
  "-") die "RETE_IOS_SIGNING_IDENTITY must not be the ad-hoc identity \"-\"" ;;
  "Apple Development:"*|"Apple Distribution:"*|"iPhone Developer:"*|"iPhone Distribution:"*) ;;
  *) die "RETE_IOS_SIGNING_IDENTITY must name an Apple Development or Apple Distribution certificate (got: $IDENTITY)" ;;
esac

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rete-ios-signing.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

mkdir -p "$(dirname "$ENV_FILE")" "$IOS_DIR/build/signing"

KEYCHAIN=""
if [ -n "${RETE_IOS_SIGNING_CERTIFICATE_BASE64:-}" ]; then
  keychain_path="${RETE_IOS_SIGNING_KEYCHAIN_PATH:-$IOS_DIR/build/signing/rete-ios-signing.keychain-db}"
  mkdir -p "$(dirname "$keychain_path")"
  if [ -f "$keychain_path" ]; then
    security delete-keychain "$keychain_path" >/dev/null 2>&1 || true
  fi
  keychain_password="$(openssl rand -hex 24)"
  security create-keychain -p "$keychain_password" "$keychain_path"
  security set-keychain-settings -lut 21600 "$keychain_path"
  security unlock-keychain -p "$keychain_password" "$keychain_path"

  p12_file="$WORK_DIR/cert.p12"
  printf '%s' "$RETE_IOS_SIGNING_CERTIFICATE_BASE64" | tr -d '\r\n' | openssl base64 -d -A -out "$p12_file"
  chmod 600 "$p12_file"
  if ! security import "$p12_file" \
    -P "${RETE_IOS_SIGNING_CERTIFICATE_PASSWORD:-}" \
    -k "$keychain_path" \
    -T /usr/bin/codesign \
    -T /usr/bin/security >/dev/null; then
    security delete-keychain "$keychain_path" >/dev/null 2>&1 || true
    die "failed to import RETE_IOS_SIGNING_CERTIFICATE_BASE64 into the temporary keychain"
  fi
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s \
    -k "$keychain_password" "$keychain_path" >/dev/null

  existing_keychains=()
  while IFS= read -r line; do
    line="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')"
    [ -n "$line" ] && existing_keychains+=("$line")
  done < <(security list-keychains -d user)
  security list-keychains -d user -s "$keychain_path" "${existing_keychains[@]+"${existing_keychains[@]}"}"
  security default-keychain -d user -s "$keychain_path"

  if ! security find-identity -v -p codesigning "$keychain_path" | grep -Fq "$IDENTITY"; then
    echo "Available code signing identities in $keychain_path:" >&2
    security find-identity -v -p codesigning "$keychain_path" >&2 || true
    security delete-keychain "$keychain_path" >/dev/null 2>&1 || true
    die "RETE_IOS_SIGNING_IDENTITY not found or not valid (expired?) in the temporary keychain: $IDENTITY"
  fi
  KEYCHAIN="$keychain_path"
  echo "Imported iOS signing identity into temporary keychain: $IDENTITY"
  echo "Temporary keychain: $keychain_path"
else
  if ! security find-identity -v -p codesigning | grep -Fq "$IDENTITY"; then
    security find-identity -v -p codesigning >&2 || true
    die "RETE_IOS_SIGNING_IDENTITY not found or not valid in the available keychains: $IDENTITY"
  fi
  echo "Using existing keychain identity: $IDENTITY"
fi

profiles_dir="${RETE_IOS_PROVISIONING_PROFILE_DIR:-$HOME/Library/MobileDevice/Provisioning Profiles}"
mkdir -p "$profiles_dir"

read_profile_source() {
  local kind="$1"
  local base64_name="RETE_IOS_PROVISIONING_PROFILE_APP_BASE64"
  local path_name="RETE_IOS_PROVISIONING_PROFILE_APP"
  if [ "$kind" = "broadcast" ]; then
    base64_name="RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64"
    path_name="RETE_IOS_PROVISIONING_PROFILE_BROADCAST"
  fi
  local base64_value="${!base64_name:-}"
  local path_value="${!path_name:-}"
  if [ -n "$base64_value" ]; then
    local target="$WORK_DIR/$kind.mobileprovision"
    printf '%s' "$base64_value" | tr -d '\r\n' | openssl base64 -d -A -out "$target"
    printf '%s' "$target"
  elif [ -n "$path_value" ]; then
    [ -f "$path_value" ] || die "$path_name not found: $path_value"
    printf '%s' "$path_value"
  else
    die "set $base64_name (or $path_name) for the $kind provisioning profile"
  fi
}

install_profile() {
  local kind="$1"
  local bundle_id="$2"
  local source
  source="$(read_profile_source "$kind")"
  local decoded="$WORK_DIR/$kind.plist"
  if ! security cms -D -i "$source" >"$decoded"; then
    die "security cms -D failed for the $kind provisioning profile: $source"
  fi
  local uuid
  if ! uuid="$(python3 "$IOS_DIR/scripts/provisioning_profile.py" \
      --plist "$decoded" \
      --bundle-id "$bundle_id" \
      --team-id "$TEAM" \
      --app-group "$APP_GROUP" \
      --kind "$kind")"; then
    die "provisioning profile validation failed for $kind ($bundle_id)"
  fi
  cp "$source" "$profiles_dir/$uuid.mobileprovision"
  echo "Installed $kind provisioning profile $uuid for $bundle_id" >&2
  printf '%s' "$uuid"
}

APP_PROFILE_UUID="$(install_profile app "$BUNDLE_ID")"
BROADCAST_PROFILE_UUID="$(install_profile broadcast "$BROADCAST_BUNDLE_ID")"

{
  printf 'IOS_SIGNING_KEYCHAIN=%q\n' "$KEYCHAIN"
  printf 'IOS_APP_PROFILE_UUID=%q\n' "$APP_PROFILE_UUID"
  printf 'IOS_BROADCAST_PROFILE_UUID=%q\n' "$BROADCAST_PROFILE_UUID"
  printf 'IOS_APP_BUNDLE_ID=%q\n' "$BUNDLE_ID"
  printf 'IOS_BROADCAST_BUNDLE_ID=%q\n' "$BROADCAST_BUNDLE_ID"
  printf 'IOS_APP_GROUP=%q\n' "$APP_GROUP"
} >"$ENV_FILE"
echo "Wrote signing environment: $ENV_FILE"
