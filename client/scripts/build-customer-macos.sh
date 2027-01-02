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

probe_establishes_macos_minimum() {
  local output="$1"
  [ -n "$output" ] || return 1
  printf '%s\n' "$output" | LC_ALL=C awk '
    function valid_version(v, parts, n, i, p) {
      if (v !~ /^[0-9]+\.[0-9]+(\.[0-9]+)?$/) return 0
      n = split(v, parts, /\./)
      for (i = 1; i <= n; i++) {
        p = parts[i]
        if (p ~ /^0[0-9]/) return 0
      }
      return 1
    }
    function qualifies(v, parts, maj, min) {
      if (!valid_version(v)) return 0
      split(v, parts, /\./)
      maj = parts[1] + 0
      min = parts[2] + 0
      if (maj > 10) return 1
      if (maj < 10) return 0
      if (min > 15) return 1
      if (min < 15) return 0
      return 1
    }
    function finish_command() {
      if (!cmd_open) return 1
      if (!have_cmd || !have_platform || !have_minos) return 0
      if (!qualifies(minos)) return 0
      cmd_open = 0
      slice_commands++
      return 1
    }
    BEGIN {
      bad = 0
      slice_started = 0
      anonymous_slice = 0
      slices = 0
      slice_commands = 0
      cmd_open = 0
      have_cmd = 0
      have_platform = 0
      have_cmdsize = 0
      have_minos = 0
      have_sdk = 0
      have_ntools = 0
      have_tool = 0
      have_tool_version = 0
      minos = ""
    }
    {
      line = $0
      sub(/\r$/, "", line)
      sub(/^[ \t]+/, "", line)
      sub(/[ \t]+$/, "", line)
      if (line == "") next
      if (bad) next

      if (line ~ /:$/) {
        if (line == ":") { bad = 1; next }
        if (anonymous_slice) { bad = 1; next }
        if (cmd_open && !finish_command()) { bad = 1; next }
        if (slice_started && slice_commands != 1) { bad = 1; next }
        slice_started = 1
        slices++
        slice_commands = 0
        next
      }

      if (line ~ /^Load command[ \t]/) {
        if (cmd_open && !finish_command()) { bad = 1; next }
        n = split(line, f)
        if (n != 3 || f[1] != "Load" || f[2] != "command" || f[3] !~ /^[0-9]+$/) { bad = 1; next }
        if (!slice_started) {
          slice_started = 1
          anonymous_slice = 1
          slices++
          slice_commands = 0
        }
        cmd_open = 1
        have_cmd = 0
        have_platform = 0
        have_cmdsize = 0
        have_minos = 0
        have_sdk = 0
        have_ntools = 0
        have_tool = 0
        have_tool_version = 0
        minos = ""
        next
      }

      if (!cmd_open) { bad = 1; next }
      n = split(line, f)
      if (n < 1) { bad = 1; next }
      key = f[1]
      if (key == "cmd") {
        if (n != 2 || have_cmd || f[2] != "LC_BUILD_VERSION") { bad = 1; next }
        have_cmd = 1
      } else if (key == "cmdsize") {
        if (n != 2 || have_cmdsize || f[2] !~ /^[0-9]+$/) { bad = 1; next }
        have_cmdsize = 1
      } else if (key == "platform") {
        if (n != 2 || have_platform || (f[2] != "MACOS" && f[2] != "1")) { bad = 1; next }
        have_platform = 1
      } else if (key == "minos") {
        if (n != 2 || have_minos || !valid_version(f[2])) { bad = 1; next }
        minos = f[2]
        have_minos = 1
      } else if (key == "sdk") {
        if (n != 2 || have_sdk || (!valid_version(f[2]) && f[2] != "n/a")) { bad = 1; next }
        have_sdk = 1
      } else if (key == "ntools") {
        if (n != 2 || have_ntools || f[2] !~ /^[0-9]+$/) { bad = 1; next }
        have_ntools = 1
      } else if (key == "tool") {
        if (n != 2 || have_tool) { bad = 1; next }
        have_tool = 1
      } else if (key == "version") {
        if (n != 2 || have_tool_version) { bad = 1; next }
        have_tool_version = 1
      } else {
        bad = 1
      }
    }
    END {
      if (!bad) {
        if (cmd_open && !finish_command()) bad = 1
        if (!slice_started || slices < 1 || slice_commands != 1) bad = 1
      }
      exit bad ? 1 : 0
    }
  '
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
LATEST_STAGED_PKG="$TMP_DIR/$APP_NAME-latest.pkg"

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

USE_LATEST_COMPRESSION=0
VT_OUTPUT=""
if command -v xcrun >/dev/null 2>&1; then
  if VT_OUTPUT="$(xcrun vtool -show-build "$EXECUTABLE" 2>/dev/null)"; then
    if probe_establishes_macos_minimum "$VT_OUTPUT"; then
      USE_LATEST_COMPRESSION=1
    fi
  fi
fi

if [ "$USE_LATEST_COMPRESSION" -eq 1 ]; then
  if pkgbuild --min-os-version 10.15 --compression latest --component "$APP_BUNDLE" --install-location /Applications "$LATEST_STAGED_PKG"; then
    if [ ! -L "$LATEST_STAGED_PKG" ] && [ -f "$LATEST_STAGED_PKG" ] && [ -s "$LATEST_STAGED_PKG" ]; then
      STAGED_PKG="$LATEST_STAGED_PKG"
    else
      USE_LATEST_COMPRESSION=0
    fi
  else
    USE_LATEST_COMPRESSION=0
  fi
fi

if [ "$USE_LATEST_COMPRESSION" -ne 1 ]; then
  pkgbuild --component "$APP_BUNDLE" --install-location /Applications "$STAGED_PKG"
  if [ -L "$STAGED_PKG" ] || [ ! -f "$STAGED_PKG" ] || [ ! -s "$STAGED_PKG" ]; then
    die "pkgbuild did not produce a package"
  fi
fi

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
