#!/bin/bash
# Create an ephemeral keychain for macOS Developer ID signing and import the
# release certificate from CI secrets.
#
# Required environment:
#   RETE_MACOS_CERTIFICATE_BASE64   base64 of the Developer ID Application .p12
#   RETE_MACOS_CERTIFICATE_PASSWORD .p12 password
#   RETE_MACOS_SIGNING_IDENTITY    full identity, e.g.
#                                   "Developer ID Application: Example Corp (TEAMID)"
# Optional:
#   RETE_MACOS_KEYCHAIN_PATH        keychain path (default under $RUNNER_TEMP)
#   GITHUB_ENV                      when set, RETE_MACOS_KEYCHAIN is exported
#                                   to later workflow steps
#
# The script fails if the identity is missing, expired or not a Developer ID
# Application certificate. It never prints secret values.
set -euo pipefail

fail() {
  echo "error: $*" >&2
  exit 1
}

require_env() {
  local name="$1"
  local value="${!name:-}"
  [ -n "$value" ] || fail "$name is required"
}

cleanup() {
  if [ -n "${P12_FILE:-}" ] && [ -f "$P12_FILE" ]; then
    rm -f "$P12_FILE"
  fi
}
trap cleanup EXIT

if [ "${1:-}" = "--cleanup" ]; then
  keychain="${RETE_MACOS_KEYCHAIN:-}"
  if [ -n "$keychain" ] && [ -f "$keychain" ]; then
    security delete-keychain "$keychain" >/dev/null 2>&1 || true
    echo "Deleted temporary keychain: $keychain"
  fi
  exit 0
fi

if [ "$#" -gt 0 ]; then
  fail "unknown argument: $1 (usage: macos-keychain.sh [--cleanup])"
fi

require_env RETE_MACOS_CERTIFICATE_BASE64
require_env RETE_MACOS_CERTIFICATE_PASSWORD
require_env RETE_MACOS_SIGNING_IDENTITY

identity="$RETE_MACOS_SIGNING_IDENTITY"
case "$identity" in
  "-") fail "RETE_MACOS_SIGNING_IDENTITY must not be the ad-hoc identity \"-\"" ;;
  "Developer ID Application:"*) ;;
  *) fail "RETE_MACOS_SIGNING_IDENTITY must name a Developer ID Application certificate (got: $identity)" ;;
esac

fail_cleanup_keychain() {
  local path="$1"
  if [ -f "$path" ]; then
    security delete-keychain "$path" >/dev/null 2>&1 || true
  fi
}

keychain_path="${RETE_MACOS_KEYCHAIN_PATH:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/rete-macos-signing.keychain-db}"
keychain_dir="$(dirname "$keychain_path")"
mkdir -p "$keychain_dir"
fail_cleanup_keychain "$keychain_path"

keychain_password="$(openssl rand -hex 24)"
security create-keychain -p "$keychain_password" "$keychain_path"
# Keep the keychain unlocked for the duration of the build; lock when sleeping.
security set-keychain-settings -lut 21600 "$keychain_path"
security unlock-keychain -p "$keychain_password" "$keychain_path"

P12_FILE="$(mktemp "${TMPDIR:-/tmp}/rete-macos-cert.XXXXXX.p12")"
chmod 600 "$P12_FILE"
printf '%s' "$RETE_MACOS_CERTIFICATE_BASE64" | tr -d '\r\n' | openssl base64 -d -A -out "$P12_FILE"

if ! security import "$P12_FILE" \
  -P "$RETE_MACOS_CERTIFICATE_PASSWORD" \
  -k "$keychain_path" \
  -T /usr/bin/codesign \
  -T /usr/bin/security >/dev/null; then
  fail_cleanup_keychain "$keychain_path"
  fail "failed to import RETE_MACOS_CERTIFICATE_BASE64 into the temporary keychain"
fi
security set-key-partition-list -S apple-tool:,apple:,codesign: -s \
  -k "$keychain_password" "$keychain_path" >/dev/null

# Make the temporary keychain visible to codesign/xcodebuild and put it first.
existing_keychains=()
while IFS= read -r line; do
  line="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')"
  [ -n "$line" ] && existing_keychains+=("$line")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain_path" "${existing_keychains[@]+"${existing_keychains[@]}"}"
security default-keychain -d user -s "$keychain_path"

if ! security find-identity -v -p codesigning "$keychain_path" | grep -Fq "$identity"; then
  echo "Available code signing identities in $keychain_path:" >&2
  security find-identity -v -p codesigning "$keychain_path" >&2 || true
  fail_cleanup_keychain "$keychain_path"
  fail "RETE_MACOS_SIGNING_IDENTITY not found or not valid (expired?) in the temporary keychain: $identity"
fi

# Log certificate subject and expiry for the release evidence without secrets.
if cert_pem="$(security find-certificate -c "$identity" -p "$keychain_path" 2>/dev/null)"; then
  printf '%s\n' "$cert_pem" | openssl x509 -noout -subject -enddate 2>/dev/null || true
  if ! printf '%s\n' "$cert_pem" | openssl x509 -noout -checkend 0 >/dev/null 2>&1; then
    fail_cleanup_keychain "$keychain_path"
    fail "the Developer ID Application certificate has expired: $identity"
  fi
fi

if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "RETE_MACOS_KEYCHAIN=$keychain_path"
    echo "RETE_MACOS_SIGNING_IDENTITY=$identity"
  } >> "$GITHUB_ENV"
else
  echo "RETE_MACOS_KEYCHAIN=$keychain_path"
fi
echo "Imported Developer ID identity: $identity"
echo "Temporary keychain: $keychain_path"
