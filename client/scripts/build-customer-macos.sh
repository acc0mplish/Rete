#!/bin/bash
# Build a standalone Rete Customer macOS app and component installer package.
# Usage: bash build-customer-macos.sh <origin> <version> <output.pkg>
# Requires macOS with swiftc, codesign, pkgbuild, and plutil on PATH.
# The app is ad hoc signed only; nothing is installed or deployed.

set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: bash build-customer-macos.sh <origin> <version> <output.pkg>

  origin      https://host[:port] (no path, query, or fragment), or
              http://127.0.0.1:<port> for local QA only
  version     numeric bundle version with up to three components, e.g. 1.2.3
  output.pkg  destination path; it must not already exist
USAGE
}

die() {
  printf 'build-customer-macos.sh: %s\n' "$*" >&2
  exit 1
}

if [ "$#" -eq 1 ]; then
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
  esac
fi

if [ "$#" -ne 3 ]; then
  usage >&2
  exit 2
fi

ORIGIN="$1"
VERSION="$2"
OUTPUT_ARG="$3"

validate_port() {
  local port="$1"
  case "$port" in
    ''|0*|*[!0-9]*) return 1 ;;
  esac
  [ "${#port}" -le 5 ] || return 1
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ]
}

validate_hostname() {
  local host="$1"
  local label
  [ -n "$host" ] || return 1
  [ "${#host}" -le 253 ] || return 1
  case "$host" in
    .*|*.|*..*|*[!A-Za-z0-9.-]*) return 1 ;;
  esac
  while [ -n "$host" ]; do
    label="${host%%.*}"
    [ "${#label}" -le 63 ] || return 1
    case "$label" in
      -*|*-) return 1 ;;
    esac
    if [ "$label" = "$host" ]; then
      host=""
    else
      host="${host#*.}"
    fi
  done
  return 0
}

validate_origin() {
  local origin="$1"
  local rest host port
  case "$origin" in
    https://*)
      rest="${origin#https://}"
      case "$rest" in
        ''|*/*|*'?'*|*'#'*|*'@'*|*[[:space:]]*) return 1 ;;
      esac
      case "$rest" in
        *:*)
          host="${rest%:*}"
          port="${rest##*:}"
          validate_port "$port" || return 1
          ;;
        *)
          host="$rest"
          ;;
      esac
      validate_hostname "$host"
      return $?
      ;;
    http://127.0.0.1:*)
      rest="${origin#http://127.0.0.1:}"
      validate_port "$rest"
      return $?
      ;;
    *)
      return 1
      ;;
  esac
}

xml_escape() {
  printf '%s' "$1" | sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g' \
    -e "s/'/\&apos;/g"
}

if ! [[ "$VERSION" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
  die "version must be one to three numeric components, for example 1.2.3"
fi

if ! validate_origin "$ORIGIN"; then
  die "origin must be a bare https://host[:port] origin or http://127.0.0.1:<port>"
fi

[ -n "$OUTPUT_ARG" ] || die "output path must not be empty"
case "$OUTPUT_ARG" in
  */) die "output path must name a file, not a directory: $OUTPUT_ARG" ;;
esac

OUTPUT_DIR_INPUT="$(dirname "$OUTPUT_ARG")"
OUTPUT_BASE="$(basename "$OUTPUT_ARG")"
case "$OUTPUT_BASE" in
  ''|.|..) die "invalid output path: $OUTPUT_ARG" ;;
esac
[ -d "$OUTPUT_DIR_INPUT" ] || die "output directory does not exist: $OUTPUT_DIR_INPUT"
OUTPUT_DIR="$(cd "$OUTPUT_DIR_INPUT" && pwd -P)"
OUTPUT="$OUTPUT_DIR/$OUTPUT_BASE"
if [ -e "$OUTPUT" ] || [ -L "$OUTPUT" ]; then
  die "refusing to overwrite existing output: $OUTPUT"
fi
[ -w "$OUTPUT_DIR" ] || die "output directory is not writable: $OUTPUT_DIR"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SOURCE="$SCRIPT_DIR/customer.swift"
[ -f "$SOURCE" ] || die "missing sibling customer.swift: $SOURCE"
[ -r "$SOURCE" ] || die "cannot read sibling customer.swift: $SOURCE"
ICON_SOURCE="$SCRIPT_DIR/customer-icon.png"
[ -f "$ICON_SOURCE" ] || die "missing sibling customer-icon.png: $ICON_SOURCE"
[ -r "$ICON_SOURCE" ] || die "cannot read sibling customer-icon.png: $ICON_SOURCE"

for tool in swiftc codesign pkgbuild plutil sed mktemp sips iconutil; do
  command -v "$tool" >/dev/null 2>&1 || die "required tool not found: $tool"
done

if ! TMP_DIR="$(umask 077; mktemp -d "${TMPDIR:-/tmp}/rete-customer-build.XXXXXX")"; then
  die "could not create a private temporary directory"
fi
[ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ] || die "could not create a private temporary directory"

cleanup() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR" || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

APP_NAME="ReteCustomer"
APP_BUNDLE="$TMP_DIR/$APP_NAME.app"
CONTENTS="$APP_BUNDLE/Contents"
EXECUTABLE="$CONTENTS/MacOS/$APP_NAME"
PLIST="$CONTENTS/Info.plist"
STAGED_PKG="$TMP_DIR/$APP_NAME.pkg"

mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"

ICONSET="$TMP_DIR/AppIcon.iconset"
mkdir -p "$ICONSET"
for spec in \
  "16 icon_16x16.png" \
  "32 icon_16x16@2x.png" \
  "32 icon_32x32.png" \
  "64 icon_32x32@2x.png" \
  "128 icon_128x128.png" \
  "256 icon_128x128@2x.png" \
  "256 icon_256x256.png" \
  "512 icon_256x256@2x.png" \
  "512 icon_512x512.png" \
  "1024 icon_512x512@2x.png"; do
  size="${spec%% *}"
  name="${spec#* }"
  sips -z "$size" "$size" "$ICON_SOURCE" --out "$ICONSET/$name" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$CONTENTS/Resources/AppIcon.icns"
[ -s "$CONTENTS/Resources/AppIcon.icns" ] || die "iconutil did not produce AppIcon.icns"

ESC_ORIGIN="$(xml_escape "$ORIGIN")"
ESC_VERSION="$(xml_escape "$VERSION")"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Rete Customer</string>
  <key>CFBundleExecutable</key>
  <string>$APP_NAME</string>
  <key>CFBundleIdentifier</key>
  <string>kr.co.klic.rete.customer</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Rete Customer</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$ESC_VERSION</string>
  <key>CFBundleVersion</key>
  <string>$ESC_VERSION</string>
  <key>ReteCustomerURL</key>
  <string>$ESC_ORIGIN/customer/</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST" >/dev/null

# Compile for the current machine only; no cross-compilation or SDK override.
swiftc -O "$SOURCE" -o "$EXECUTABLE"
[ -x "$EXECUTABLE" ] || die "swiftc did not produce an executable"

codesign --force --sign - --timestamp=none "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"

pkgbuild --component "$APP_BUNDLE" --install-location /Applications "$STAGED_PKG"
[ -s "$STAGED_PKG" ] || die "pkgbuild did not produce a package"

if [ -e "$OUTPUT" ] || [ -L "$OUTPUT" ]; then
  die "refusing to overwrite existing output: $OUTPUT"
fi
if ! mv -n "$STAGED_PKG" "$OUTPUT"; then
  die "could not write package: $OUTPUT"
fi
if [ -e "$STAGED_PKG" ]; then
  die "refusing to overwrite existing output: $OUTPUT"
fi
if [ ! -f "$OUTPUT" ] || [ ! -s "$OUTPUT" ]; then
  die "package was not written to: $OUTPUT"
fi

printf 'Built %s\n' "$OUTPUT"
