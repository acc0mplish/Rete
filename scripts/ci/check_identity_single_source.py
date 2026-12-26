#!/usr/bin/env python3
"""Identifier single-source checker (M2-05, post-rename gate state).

This checker is registered as the blocking ``identity-single-source`` gate in
``scripts/ci/gates.py``. It detects drift between the base build setting
``client/build-identity.json`` and the known duplicate or derived identity
sites after the executed M2 rename gate (``docs/prd/M2-decision-record.md``
D1-D6):

  * validates the strict base identity schema and the executed gate values:
    ``product_name = Rete`` (D1), ``bundle_id = app.airhand.client`` and
    ``application_id = app.airhand.android`` and ``data_path = airhand``
    (legacy kept by D1), ``service_identifier = Airhand`` and
    ``virtual_device_identifier = airhand-virtual-display`` (persisted legacy
    by D4), and ``update_asset_name = Rete_{version}_{profile}_{target}``
    (canonical D6 template; legacy ``Airhand_...`` fallbacks remain allowed in
    updater compatibility code),
  * checks the static Tauri fallback (``productName`` / ``identifier``),
  * checks the ``BASE_*`` constants in ``crates/rete-module``
    ``white_label.rs``,
  * checks the mobile resolver and web branding base derivation,
  * checks derived iOS App Group / URL scheme / fallback values, Android
    namespace / debug suffix / archive name, runtime update templates,
    update manifest names, installer staging names and release artifact
    prefixes. Updater-derived checks accept the canonical Rete name and the
    explicit D6 legacy ``Airhand_...`` compatibility aliases/manifests,
  * scans the repository for unexpected hardcoded base product names (including
    fallback/ternary/default, Basic realm, User-Agent, directory and localized
    UI resource forms), data path / URL scheme, service identifier, update
    channel prefix, app identifiers, default server and update-name literals.
    Rust ``#[cfg(test)]`` inline modules/functions are masked, while
    out-of-line declarations such as ``#[cfg(test)] mod tests;`` mask only the
    declaration so following production code stays visible.

Wire-frozen strings (ALPN, Noise/pairing/PAKE/session labels and persisted
DPAPI entropy) are explicitly allowlisted and reported as frozen rather than
unexpected. The legacy values that D1/D4 keep, legacy fallback compatibility
code, historical documentation, tests, generated/package-path occurrences,
localization keys and validated legacy sites are explicitly allowlisted with
reasons below; new unexpected Rete/airhand literals still fail ``--check``.

Usage:
  python3 scripts/ci/check_identity_single_source.py [--root PATH]
      [--identity PATH] [--check] [--json] [--max-samples N]

Preflight/informational mode (default) exits 1 only for structural drift or
scanner errors. ``--check`` additionally fails on unexpected hardcoded base
identity literals; CI runs ``--check`` as the ``identity-single-source`` gate.
"""
from __future__ import annotations

import argparse
import fnmatch
import ipaddress
import json
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Pattern

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]
DEFAULT_IDENTITY = Path("client/build-identity.json")
EXPECTED_SCHEMA_VERSION = 1

BASE_IDENTITY_FIELDS = (
    "schema_version",
    "product_name",
    "bundle_id",
    "application_id",
    "data_path",
    "service_identifier",
    "virtual_device_identifier",
    "default_server",
    "update_channel_prefix",
    "update_asset_name",
)
BASE_IDENTITY_FIELD_SET = frozenset(BASE_IDENTITY_FIELDS)

# Executed M2 rename gate contract (docs/prd/M2-decision-record.md D1/D4/D6).
# Fields not listed here (default_server, update_channel_prefix) remain the
# existing baseline values. D1 keeps the legacy app/bundle/data identifiers,
# D4 keeps the persisted service/virtual-device legacy values, and D6 makes
# the Rete profile-qualified template canonical.
EXPECTED_BASE_IDENTITY_VALUES = {
    "product_name": "Rete",
    "bundle_id": "app.airhand.client",
    "application_id": "app.airhand.android",
    "data_path": "airhand",
    "service_identifier": "Airhand",
    "virtual_device_identifier": "airhand-virtual-display",
    "default_server": "127.0.0.1:4433",
    "update_channel_prefix": "stable",
    "update_asset_name": "Rete_{version}_{profile}_{target}",
}
LEGACY_PRODUCT_NAME = "Airhand"
WHITE_LABEL_REL = "crates/rete-module/src/entitlement/white_label.rs"

# ---------------------------------------------------------------------------
# Literal scan patterns and explicit allowlist
# ---------------------------------------------------------------------------

# Always skipped regardless of location: VCS metadata, caches, dependency
# trees and build output.
EXCLUDED_DIR_NAMES = frozenset(
    {
        ".git",
        ".claude",
        ".hg",
        ".svn",
        ".venv",
        "venv",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".gradle",
        ".idea",
        "node_modules",
        "target",
        "coverage",
        "ci-artifacts",
    }
)

EXCLUDED_RELATIVE_DIRS = frozenset(
    {
        "client/build",
        "client/dist",
        "client/gen",
        "client/generated",
        "client/src/generated",
        "client/src-tauri/gen",
        "android/build",
        "android/app/build",
        "ios/build",
        "web/build",
        "web/dist",
    }
)

BINARY_PROBE_BYTES = 8192
BINARY_SUFFIXES = frozenset(
    {
        ".a",
        ".bin",
        ".class",
        ".db",
        ".dll",
        ".dylib",
        ".exe",
        ".gif",
        ".gz",
        ".icns",
        ".ico",
        ".jar",
        ".jpeg",
        ".jpg",
        ".pdf",
        ".png",
        ".so",
        ".sqlite",
        ".tar",
        ".wasm",
        ".woff",
        ".woff2",
        ".zip",
    }
)


@dataclass(frozen=True)
class AllowlistEntry:
    """One explicit allowlist rule with a category and reason."""

    id: str
    category: str
    path: str
    literal: str | None = None
    token: str | None = None
    line_pattern: str | None = None
    reason: str = ""

    @property
    def whole_file(self) -> bool:
        return self.literal is None and self.token is None and self.line_pattern is None

    def to_json(self) -> dict:
        return {
            "id": self.id,
            "category": self.category,
            "path": self.path,
            "literal": self.literal,
            "token": self.token,
            "line_pattern": self.line_pattern,
            "reason": self.reason,
        }


def _frozen(entry_id: str, token: str, reason: str) -> AllowlistEntry:
    return AllowlistEntry(
        id=entry_id,
        category="frozen-wire",
        path="*",
        literal="frozen",
        token=token,
        reason=reason,
    )


# Wire-frozen and persisted compatibility strings (PRD-1 0/1, PRD-rest
# appendix E). These must not be changed by the M2 rename gate and must not
# be reported as unexpected base identity literals.
FROZEN_WIRE_ENTRIES: tuple[AllowlistEntry, ...] = (
    _frozen("frozen-alpn", "airhand/1", "Signaling ALPN wire string"),
    _frozen("frozen-direct-alpn", "airhand-direct/1", "Direct ALPN wire string"),
    _frozen("frozen-noise-prologue", "airhand e2e 9", "Noise prologue wire string"),
    _frozen("frozen-pairing-prefix", "airhand pairing 9", "Pairing password prefix"),
    _frozen("frozen-pake-controller", "airhand controller", "PAKE controller identity"),
    _frozen("frozen-pake-host", "airhand host", "PAKE host identity"),
    _frozen("frozen-key-control-datagram", "airhand control datagram", "Session key label"),
    _frozen("frozen-key-control", "airhand control", "Session key label"),
    _frozen("frozen-key-video", "airhand video", "Session key label"),
    _frozen("frozen-key-bulk", "airhand bulk", "Session key label"),
    _frozen("frozen-key-files", "airhand files", "Session key label"),
    _frozen("frozen-key-audio", "airhand audio", "Session key label"),
    _frozen("frozen-safety-code", "airhand safety code", "Safety-code derivation"),
    _frozen(
        "frozen-dpapi-control-code",
        "airhand control code secret v1",
        "Persisted Windows DPAPI entropy",
    ),
    _frozen(
        "frozen-dpapi-saved-device",
        "airhand saved device code v1",
        "Persisted Windows DPAPI entropy",
    ),
    _frozen(
        "frozen-dpapi-host-identity",
        "airhand host identity v1",
        "Persisted Windows DPAPI entropy",
    ),
    _frozen(
        "frozen-dpapi-pairing-code",
        "airhand pairing code v1",
        "Persisted Windows DPAPI entropy",
    ),
    _frozen(
        "frozen-dpapi-console-identity",
        "airhand console identity v1",
        "Persisted Windows DPAPI entropy",
    ),
)

# Explicit non-frozen allowlist entries. Whole-file entries are matched before
# reading a file; line entries allow one validated/known site in a scanned file.
ALLOWLIST: tuple[AllowlistEntry, ...] = FROZEN_WIRE_ENTRIES + (
    # Source of truth and the sites explicitly validated by this checker.
    AllowlistEntry(
        "identity-source",
        "source",
        "client/build-identity.json",
        reason="Single base identity source; validated structurally",
    ),
    AllowlistEntry(
        "checker-script",
        "checker",
        "scripts/ci/check_identity_single_source.py",
        reason="Defines the dynamic patterns and allowlist",
    ),
    AllowlistEntry(
        "tauri-fallback",
        "validated-site",
        "client/src-tauri/tauri.conf.json",
        literal="product_name",
        line_pattern=r'^\s*"productName"\s*:',
        reason="Static Tauri fallback checked against product_name",
    ),
    AllowlistEntry(
        "tauri-identifier",
        "validated-site",
        "client/src-tauri/tauri.conf.json",
        literal="bundle_id",
        line_pattern=r'^\s*"identifier"\s*:',
        reason="Static Tauri fallback checked against bundle_id",
    ),
    AllowlistEntry(
        "white-label-base-constants",
        "validated-site",
        WHITE_LABEL_REL,
        line_pattern=r"^\s*pub const BASE_",
        reason="BASE_* constants checked against base identity fields",
    ),
    AllowlistEntry(
        "ios-project-fallbacks",
        "validated-site",
        "ios/project.yml",
        line_pattern=(
            r"^\s*(?:(?:AIRHAND|RETE)_BUNDLE_ID|(?:AIRHAND|RETE)_DISPLAY_NAME|"
            r"(?:AIRHAND|RETE)_DATA_PATH|APP_GROUP|"
            r"com\.apple\.security\.application-groups|CFBundleURLSchemes):"
        ),
        reason="iOS fallback values checked against derived base identity (legacy AIRHAND_* aliases allowed)",
    ),
    AllowlistEntry(
        "tauri-other-display-literals",
        "d4-persisted-os",
        "client/src-tauri/tauri.conf.json",
        line_pattern=r"(?:Airhand|airhand|Rete|rete)",
        reason="Tauri description/display strings; productName/identifier are validated structurally",
    ),
    AllowlistEntry(
        "desktop-info-plists",
        "d4-persisted-os",
        "client/src-tauri/Info.*.plist",
        line_pattern=r"(?:Airhand|airhand|Rete|rete)",
        reason="macOS bundle persisted names and usage strings stay compatible through M2",
    ),
    AllowlistEntry(
        "ios-helper-scripts",
        "d1-legacy",
        "ios/scripts/*",
        line_pattern=r"(?:Airhand|airhand|Rete|rete)",
        reason="iOS build helper scripts consume D1 legacy bundle/data-path values",
    ),
    AllowlistEntry(
        "ios-gitignore-artifacts",
        "documented-internal",
        "ios/.gitignore",
        line_pattern=r"(?:Airhand|airhand)",
        reason="Ignored legacy Xcode build artifact names",
    ),
    AllowlistEntry(
        "ios-project-legacy-targets",
        "d4-persisted-os",
        "ios/project.yml",
        line_pattern=r"(?:Airhand|airhand|Rete|rete)",
        reason="iOS Xcode target/source directory names and persisted D1/D4 values; identity key values are structurally validated",
    ),
    AllowlistEntry(
        "ios-sharedstore-group",
        "validated-site",
        "ios/Shared/SharedStore.swift",
        line_pattern=r"group\.app\.",
        reason="App Group fallback checked against derived iOS bundle id",
    ),
    AllowlistEntry(
        "ios-sharedstore-notifications",
        "documented-internal",
        "ios/Shared/SharedStore.swift",
        line_pattern=r"app\.airhand\.ios\.host\.",
        reason="Darwin notification names derived from the iOS bundle id",
    ),
    AllowlistEntry(
        "ios-shareview-broadcast",
        "validated-site",
        "ios/Airhand/UI/ShareView.swift",
        line_pattern=r"(?:Airhand|Rete)BroadcastExtension",
        reason="Broadcast extension fallback checked against iOS bundle id",
    ),
    AllowlistEntry(
        "ios-updater-template",
        "validated-site",
        "ios/Airhand/Core/Updater.swift",
        line_pattern=r"baseTemplate",
        reason="iOS base update template checked against update_asset_name",
    ),
    AllowlistEntry(
        "android-namespace",
        "validated-site",
        "android/app/build.gradle.kts",
        line_pattern=r"^\s*namespace\s*=",
        reason="Android namespace checked against application_id",
    ),
    AllowlistEntry(
        "android-update-template",
        "validated-site",
        "android/app/src/main/java/app/airhand/android/core/Update.kt",
        line_pattern=r"(?:BASE_TEMPLATE|(?:Airhand|Rete)-update\.json)",
        reason="Runtime update template and manifest checked against base identity (D6 legacy names allowed)",
    ),
    AllowlistEntry(
        "android-package-path",
        "package-path",
        "android/app/*",
        literal="application_id",
        line_pattern=r"^\s*(?:package|import)\s+app\.airhand\.android\b",
        reason="Kotlin package/import paths follow the Android namespace",
    ),
    AllowlistEntry(
        "android-proguard-package",
        "package-path",
        "android/app/proguard-rules.pro",
        literal="application_id",
        line_pattern=r"^-keep class app\.airhand\.android\b",
        reason="R8 keep rule names the Kotlin package path",
    ),
    AllowlistEntry(
        "android-internal-actions",
        "documented-internal",
        "android/app/*",
        literal="application_id",
        line_pattern=r'ACTION_[A-Z_]+\s*=\s*"app\.airhand\.android\.',
        reason="Internal app intent action names namespaced by application id; rename tracked separately",
    ),
    AllowlistEntry(
        "registry-bindings-generated-package",
        "generated",
        "crates/rete-module/scripts/generate_registry_bindings.py",
        literal="application_id",
        line_pattern=r"package app\.airhand\.android\.module",
        reason="Generated Kotlin binding package path (rete-module crate)",
    ),
    AllowlistEntry(
        "sign-update-manifest",
        "validated-site",
        ".github/scripts/sign-update.mjs",
        literal="update_manifest",
        line_pattern=r"(?:Airhand|Rete)-update\.json",
        reason="Signed update manifest name checked against base product name (D6 legacy manifest allowed)",
    ),
    AllowlistEntry(
        "release-workflow-artifacts",
        "validated-site",
        ".github/workflows/release.yml",
        literal="release_artifact_prefix",
        line_pattern=r"(?:Airhand|Rete)_\$\{(?:VERSION|v|version)\}_",
        reason="Release artifact prefix checked against update_asset_name (D6 legacy alias allowed)",
    ),
    AllowlistEntry(
        "desktop-update-manifest",
        "validated-site",
        "client/src-tauri/src/update/install.rs",
        literal="update_manifest",
        line_pattern=r"(?:Airhand|Rete)-update\.json",
        reason="Desktop update manifest name checked against base product name (D6 legacy manifest allowed)",
    ),
    AllowlistEntry(
        "virtual-display-thread-names",
        "documented-internal",
        "client/src-tauri/src/host/virtual_display/*.rs",
        literal="virtual_device_identifier",
        line_pattern=r"(?:airhand|rete)-virtual-display",
        reason="Persisted D4 virtual-device identifier and legacy helper marker; process-local thread names may be rete-*",
    ),
    AllowlistEntry(
        "frontend-product-fallback",
        "documented-legacy",
        "client/src/lib/app-info.ts",
        literal="product_name",
        line_pattern=r"FALLBACK_PRODUCT_NAME",
        reason="Frontend product-name fallback literal for the executed Rete base",
    ),
    AllowlistEntry(
        "e2e-default-server",
        "test-dev",
        "client/src-tauri/src/e2e.rs",
        literal="default_server",
        line_pattern=r"127\.0\.0\.1:4433",
        reason="End-to-end test harness default server",
    ),
    AllowlistEntry(
        "linux-test-script",
        "test-dev",
        "client/scripts/linux-test.sh",
        literal="default_server",
        line_pattern=r"127\.0\.0\.1:4433",
        reason="Local end-to-end test script default server",
    ),
    AllowlistEntry(
        "android-probe-example",
        "test-dev",
        "android/native/examples/probe.rs",
        literal="default_server",
        line_pattern=r"127\.0\.0\.1:4433",
        reason="Manual probe example default server",
    ),
    AllowlistEntry(
        "ios-fake-host-example",
        "test-dev",
        "ios/native/examples/fake_host.rs",
        literal="default_server",
        line_pattern=r"127\.0\.0\.1:4433",
        reason="Manual fake host example default server",
    ),
    # Whole-file categories: historical documentation, test fixtures and
    # generated/build output.
    AllowlistEntry(
        "historical-docs",
        "historical-doc",
        "*.md",
        reason="Historical documentation and design records",
    ),
    AllowlistEntry(
        "historical-docs-dir",
        "historical-doc",
        "docs/*",
        reason="Historical PRD and design documentation",
    ),
    AllowlistEntry(
        "script-tests",
        "test-fixture",
        "scripts/ci/test_*.py",
        reason="Checker tests use base values as fixtures",
    ),
    AllowlistEntry(
        "mobile-resolver-tests",
        "test-fixture",
        "scripts/mobile/*.test.mjs",
        reason="Mobile resolver tests assert base values",
    ),
    AllowlistEntry(
        "update-sign-tests",
        "test-fixture",
        ".github/scripts/*.test.mjs",
        reason="Update signing tests assert base asset names",
    ),
    AllowlistEntry(
        "client-tests",
        "test-fixture",
        "client/tests/*",
        reason="Client unit tests assert base identity values",
    ),
    AllowlistEntry(
        "client-test-files",
        "test-fixture",
        "client/*.test.ts",
        reason="Client unit tests assert base identity values",
    ),
    AllowlistEntry(
        "rust-tests",
        "test-fixture",
        "crates/*/tests/*",
        reason="Rust integration tests assert base identity values",
    ),
    AllowlistEntry(
        "android-unit-tests",
        "test-fixture",
        "android/app/src/test/*",
        reason="Android tests assert base identity values",
    ),
    AllowlistEntry(
        "ios-tests",
        "test-fixture",
        "ios/Tests/*",
        reason="iOS tests assert base identity values",
    ),
    AllowlistEntry(
        "checker-test-fixture",
        "test-fixture",
        "scripts/ci/test_identity_single_source.py",
        reason="Identity checker tests use temp fixtures",
    ),
    AllowlistEntry(
        "generated-build-identity",
        "generated",
        "client/src-tauri/gen/*",
        reason="Generated Tauri build identity override",
    ),
    # ------------------------------------------------------------------
    # Explicit legacy allowlist for the executed M2 rename gate.
    #
    # D1 keeps app.airhand.* / data_path airhand / URL scheme airhand.
    # D4 keeps persisted OS identifiers (Windows service/registry/VDD, macOS
    # helper/device names, FUSE/install paths, single-instance names, DPAPI
    # entropy). D6 keeps legacy Airhand asset/manifest compatibility in the
    # updater/release path. Each rule below is path/line scoped with a reason;
    # new unexpected literals are not covered and still fail --check.
    # Product-name sites accept either the executed Rete value or the legacy
    # Airhand value so compatibility/legacy code stays explicit.
    # ------------------------------------------------------------------
    AllowlistEntry(
        "android-log-tags",
        "documented-internal",
        "android/app/src/main/java/app/airhand/android/*",
        literal="data_path",
        line_pattern=(
            r'(?:TAG\s*=\s*"airhand"|Log\.[A-Za-z]\(\s*"airhand"|'
            r'android\.util\.Log\.[A-Za-z]\(\s*"airhand"|'
            r'"airhand", w, h, dpi)'
        ),
        reason="Android log tags and virtual-display name use legacy lowercase data path identifier",
    ),
    AllowlistEntry(
        "android-clipfiles-product-directory",
        "documented-legacy",
        "android/app/src/main/java/app/airhand/android/core/ClipFiles.kt",
        line_pattern=r'"(?:Airhand|Rete)"',
        reason="Android clipfile save directory hardcodes product directory name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "android-clipboard-default-label",
        "documented-legacy",
        "android/app/src/main/java/app/airhand/android/AirhandApp.kt",
        line_pattern=r'label:\s*String\s*=\s*"(?:Airhand|Rete)"',
        reason="Android clipboard default label hardcodes product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "android-update-user-agent",
        "documented-legacy",
        "android/app/src/main/java/app/airhand/android/core/Update.kt",
        line_pattern=r'"User-Agent",\s*"(?:Airhand|Rete)/',
        reason="Android updater User-Agent template hardcodes product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "ios-sharedstore-product-sites",
        "d1-legacy",
        "ios/Shared/SharedStore.swift",
        line_pattern=(
            r'(?:appendingPathComponent\("(?:Airhand|Rete)"|'
            r'isEmpty \? "(?:Airhand|Rete)")'
        ),
        reason="D1 keeps iOS shared data subdirectory; display-name fallback uses product name",
    ),
    AllowlistEntry(
        "ios-clipfiles-product-directory",
        "d1-legacy",
        "ios/Airhand/Controller/ClipFiles.swift",
        line_pattern=r'appendingPathComponent\("(?:Airhand|Rete)"',
        reason="D1 keeps iOS shared document subdirectory/name",
    ),
    AllowlistEntry(
        "ios-clipfiles-error-domain",
        "documented-internal",
        "ios/Airhand/Controller/ClipFiles.swift",
        literal="data_path",
        line_pattern=r'NSError\(domain: "airhand"',
        reason="iOS clipfile local error domain uses legacy lowercase identifier",
    ),
    AllowlistEntry(
        "ios-updater-user-agent",
        "documented-legacy",
        "ios/Airhand/Core/Updater.swift",
        line_pattern=r'setValue\("(?:Airhand|Rete)/',
        reason="iOS update check User-Agent template hardcodes product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "ios-app-model-url-scheme",
        "d1-legacy",
        "ios/Airhand/Core/AppModel.swift",
        literal="data_path",
        line_pattern=r'url\.scheme\s*==\s*"airhand"',
        reason="D1 keeps URL scheme airhand; checked against base data_path",
    ),
    AllowlistEntry(
        "ios-native-log-category",
        "documented-internal",
        "ios/Shared/Native.swift",
        literal="data_path",
        line_pattern=r'category:\s*"airhand"',
        reason="os.Logger category uses legacy lowercase identifier",
    ),
    AllowlistEntry(
        "web-auth-realm",
        "documented-legacy",
        "web/src/auth.rs",
        line_pattern=r'(?:Basic realm="(?:Airhand|Rete)"|"(?:Airhand|Rete): password required")',
        reason="Web console Basic auth realm and error message use product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "web-update-channel-type",
        "validated-site",
        "client/src/lib/api.ts",
        literal="update_channel_prefix",
        line_pattern=r"UpdateChannel\s*=",
        reason="Update channel TypeScript union enumerates the valid channel prefixes",
    ),
    AllowlistEntry(
        "desktop-update-user-agent",
        "documented-legacy",
        "client/src-tauri/src/update/install.rs",
        line_pattern=r'"(?:Airhand|Rete)/\{\}',
        reason="Desktop update check User-Agent template uses product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "desktop-process-assertion-names",
        "documented-internal",
        "client/src-tauri/src/host/power.rs",
        line_pattern=r'"(?:Airhand|Rete): ',
        reason="Power assertion names use product prefix (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "desktop-host-process-detection",
        "documented-internal",
        "client/src-tauri/src/host/power.rs",
        line_pattern=r'contains\("(?:Airhand|Rete)"\)',
        reason="Host process detection matches legacy or Rete product executable name",
    ),
    AllowlistEntry(
        "winsvc-display-name",
        "documented-legacy",
        "client/src-tauri/src/winsvc/*",
        line_pattern=(
            r'(?:w!\("(?:Airhand|Rete)"\)|HSTRING::from\("(?:Airhand|Rete)"\)|'
            r'format!\("(?:Airhand|Rete): |"(?:Airhand|Rete) service)'
        ),
        reason="Windows service and message-box display names use product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "d4-winsvc-persisted-os",
        "d4-persisted-os",
        "client/src-tauri/src/winsvc/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 persisted Windows service/pipe/event/registry/install identifiers stay legacy airhand during M2",
    ),
    AllowlistEntry(
        "desktop-dpapi-description",
        "documented-internal",
        "client/src-tauri/src/config.rs",
        line_pattern=r'w!\("(?:Airhand|Rete)"\)',
        reason="Windows DPAPI description argument uses product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "desktop-ui-product-literals",
        "documented-legacy",
        "client/src-tauri/src/host/*",
        line_pattern=(
            r'(?:w!\("(?:Airhand|Rete)"\)|APPLICATION_NAME,\s*"(?:Airhand|Rete)"|'
            r'EiHandshaker::new\("(?:Airhand|Rete)"|manufacturer\("(?:Airhand|Rete)"\)|'
            r'"TERM_PROGRAM",\s*"(?:Airhand|Rete)"|'
            r'Client::connect\("(?:Airhand|Rete)|'
            r'Stream::new\(&mut self\.context, "(?:Airhand|Rete)|'
            r'"(?:Airhand|Rete): )'
        ),
        reason="Desktop host helper names (annotation, PulseAudio, EIS, USB mic, terminal env) use product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "desktop-virtual-display-product-name",
        "documented-legacy",
        "client/src-tauri/src/host/virtual_display/saver/cover.rs",
        line_pattern=r'w!\("(?:Airhand|Rete)"\)',
        reason="Virtual display privacy saver window title uses product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "d4-single-instance-names",
        "d4-persisted-os",
        "client/src-tauri/src/single_instance.rs",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 single-instance IPC names stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-clipfiles-os-names",
        "d4-persisted-os",
        "client/src-tauri/src/clipfiles/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 FUSE/mount/clipboard/install names stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-awdl-helper-names",
        "d4-persisted-os",
        "client/src-tauri/src/awdl/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 macOS AWDL helper label/paths/greeting stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-device-names-mic",
        "d4-persisted-os",
        "client/src-tauri/src/host/mic/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 persisted virtual device names (Airhand Microphone) stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-device-names-camera",
        "d4-persisted-os",
        "client/src-tauri/src/host/camera.rs",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 persisted virtual device names (Airhand Camera/Screen) stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-virtual-display-os-names",
        "d4-persisted-os",
        "client/src-tauri/src/host/virtual_display/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 persisted Windows VDD registry/device and virtual device identifiers stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-audio-device-names",
        "d4-persisted-os",
        "client/src-tauri/src/host/audio/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 persisted audio device/stream names stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-login-item-install-paths",
        "d4-persisted-os",
        "client/src-tauri/src/login_item.rs",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 persisted macOS install/application bundle paths stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-uninstall-legacy-cleanup",
        "d4-persisted-os",
        "client/src-tauri/src/uninstall.rs",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 uninstall cleanup must recognize legacy helper/device/install names",
    ),
    AllowlistEntry(
        "d4-update-install-paths",
        "d4-persisted-os",
        "client/src-tauri/src/update/install.rs",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 Linux install path /usr/bin/airhand and legacy staging names stay compatible",
    ),
    AllowlistEntry(
        "d4-windows-installer-names",
        "d4-persisted-os",
        "client/src-tauri/windows/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 Windows installer/service/registry/VDD/uninstall keys stay legacy through M2",
    ),
    AllowlistEntry(
        "d4-linux-installer-paths",
        "d4-persisted-os",
        "client/src-tauri/linux/*",
        line_pattern=r"(?:Airhand|airhand)",
        reason="D4 Linux package/prerm install path stays legacy through M2",
    ),
    AllowlistEntry(
        "android-icon-generator-product",
        "documented-legacy",
        "android/scripts/gen_icons.py",
        line_pattern=r'^\s*text\s*=\s*"(?:Airhand|Rete)"',
        reason="Android icon generator fallback label uses product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "frontend-title-fallback",
        "documented-legacy",
        "client/src/components/TitleBar.tsx",
        line_pattern=r'web \? .* : "(?:Airhand|Rete)"',
        reason="Web title bar fallback uses product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "frontend-brand-watermark",
        "documented-legacy",
        "client/src/styles.css",
        line_pattern=r'content:\s*"(?:Airhand|Rete)"',
        reason="CSS brand watermark uses product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "mobile-white-label-staging-dir",
        "documented-legacy",
        "scripts/mobile/white-label-config.mjs",
        line_pattern=r'path\.join\(stageRoot,\s*"(?:Airhand|Rete)"',
        reason="White-label Xcode staging directory uses product name (Rete or legacy Airhand)",
    ),
    AllowlistEntry(
        "mobile-white-label-reserved-brand-ids",
        "documented-legacy",
        "scripts/mobile/white-label-config.mjs",
        literal="data_path",
        line_pattern=r'const RESERVED_BRAND_IDS = new Set\(\["airhand"',
        reason="Reserved brand ID list intentionally includes the legacy airhand identifier",
    ),
    AllowlistEntry(
        "desktop-uninstall-exe-fallback",
        "documented-legacy",
        "client/src-tauri/src/lib.rs",
        literal="data_path",
        line_pattern=r'unwrap_or_else\(\|\|\s*"airhand"',
        reason="Uninstall plan executable-name fallback uses retained D1 data path",
    ),
    AllowlistEntry(
        "desktop-tray-id",
        "documented-internal",
        "client/src-tauri/src/tray.rs",
        literal="data_path",
        line_pattern=r'const TRAY_ID:\s*&str\s*=\s*"airhand"',
        reason="Tray icon identifier uses retained lowercase data path",
    ),
    AllowlistEntry(
        "desktop-clipfiles-fuse-name",
        "d4-persisted-os",
        "client/src-tauri/src/clipfiles/linux.rs",
        literal="data_path",
        line_pattern=r'FSName\("airhand"',
        reason="D4 FUSE filesystem name stays legacy airhand through M2",
    ),
    AllowlistEntry(
        "desktop-latency-bench-server-name",
        "test-fixture",
        "client/src-tauri/src/host/session/latency_bench.rs",
        literal="data_path",
        line_pattern=r'const SERVER_NAME:\s*&str\s*=\s*"airhand"',
        reason="Out-of-line test benchmark module uses retained base data path as server name",
    ),
    AllowlistEntry(
        "audit-storage-path",
        "compat-migration",
        "crates/rete-audit/src/paths.rs",
        literal="data_path",
        line_pattern=r'(join\("airhand"\)|const LEGACY_AUDIT_DIRECTORY:\s*&str\s*=\s*"airhand")',
        reason="D3 audit migration compatibility names legacy airhand directories; default paths use rete",
    ),
    AllowlistEntry(
        "link-sni-fallback",
        "documented-internal",
        "crates/rete-link/src/net.rs",
        literal="data_path",
        line_pattern=r'"airhand"\.to_string\(\)',
        reason="IP-address relay SNI fallback uses retained D1 data path/certificate name",
    ),
    AllowlistEntry(
        "link-direct-server-name",
        "documented-internal",
        "crates/rete-link/src/direct/tls.rs",
        literal="data_path",
        line_pattern=r'SERVER_NAME:\s*&str\s*=\s*"airhand"',
        reason="Direct QUIC self-signed certificate name uses legacy certificate name",
    ),
    AllowlistEntry(
        "mobile-android-log-tag",
        "documented-internal",
        "crates/rete-mobile/src/rt.rs",
        literal="data_path",
        line_pattern=r'__android_log_write.*c"airhand"',
        reason="Android native log tag uses legacy lowercase identifier",
    ),
    AllowlistEntry(
        "white-label-reserved-brand-ids",
        "documented-internal",
        WHITE_LABEL_REL,
        literal="data_path",
        line_pattern=r'^\s*pub const RESERVED_BRAND_IDS',
        reason="Reserved brand id list includes the legacy base data path",
    ),
    AllowlistEntry(
        "rust-package-metadata",
        "compat-legacy",
        "*/Cargo.toml",
        literal="data_path",
        line_pattern=r'^\s*(?:name|default-run)\s*=\s*"(?:airhand|rete)"',
        reason="Legacy Rust package/binary metadata may retain the airhand name during compatibility",
    ),
    AllowlistEntry(
        "rust-package-description",
        "documented-internal",
        "*/Cargo.toml",
        literal="service_identifier",
        line_pattern=r'^\s*description\s*=',
        reason="Crate description metadata may retain the legacy product word during compatibility",
    ),
    AllowlistEntry(
        "rust-package-lock",
        "compat-legacy",
        "*/Cargo.lock",
        literal="data_path",
        line_pattern=r'^name = "(?:airhand|rete)"$',
        reason="Cargo lock legacy package entry may retain the airhand name during compatibility",
    ),
    AllowlistEntry(
        "rename-readiness-checker",
        "checker",
        "scripts/ci/check_rename_readiness.py",
        line_pattern=r"(?:airhand|Airhand|rete|Rete)",
        reason="Rename readiness checker defines legacy/allowlist patterns",
    ),
    AllowlistEntry(
        "ci-matrix-binary-name",
        "test-dev",
        "scripts/ci/run_matrix_cell.py",
        line_pattern=r'"(?:airhand|rete)"(?:\s*,\s*"(?:airhand|rete)\.exe"|\.exe)',
        reason="CI matrix binary lookup may retain legacy or new package binary name",
    ),
    AllowlistEntry(
        "server-broker-tests",
        "test-fixture",
        "server/src/broker/tests.rs",
        reason="Broker tests use base data path as SNI and test host name",
    ),
    AllowlistEntry(
        "d6-legacy-asset-manifests",
        "d6-legacy-compat",
        "*",
        line_pattern=(
            r'(?:Airhand_(?:\$\{|\{version\}|[0-9])|Airhand-update\.json|'
            r'\.Airhand-(?:update|old)-|Airhand-old-|Airhand-server_)'
        ),
        reason="D6 publishes legacy Airhand asset/manifest compatibility names for one major",
    ),
) + (
    AllowlistEntry(
        "ios-l10n-product-strings",
        "documented-legacy",
        "ios/Shared/L10n.swift",
        line_pattern=(
            r'"(?:data_note|files_failed|files_save|files_saved|'
            r'gamepad_no_driver_windows|gamepad_no_permission|gamepad_screen_unknown|'
            r'notice_android_no_input|notice_mac_awdl|notice_mac_no_input|'
            r'notice_mac_no_screen|notice_mac_no_screen_input|pairing_hint|'
            r'pairing_title|privacy_unavailable_mac|problem_extension_unavailable|'
            r'problem_host_key_changed|problem_incompatible_update_app|'
            r'problem_pairing_required|problem_peer_incompatible_update_app|'
            r'problem_peer_incompatible_update_peer|problem_terminal_unavailable|'
            r'setup_server_body|setup_server_title|share_code_message|'
            r'share_ext_failed|share_ext_no_server|share_intro_body|share_intro_title|'
            r'update_auto|update_auto_desc|update_available|update_available_pre|'
            r'update_found|update_up_to_date|update_view)"\s*:'
        ),
        reason="iOS localization entries embed product name (Rete, or legacy Airhand); current keys allowlisted",
    ),
    AllowlistEntry(
        "android-strings-product-entries",
        "documented-legacy",
        "android/app/src/main/res/values*/strings.xml",
        line_pattern=(
            r'name="(?:a11y_guide_steps|accessibility_description|'
            r'accessibility_label|clip_files_saved|crash_log_notice|crash_log_text|'
            r'device_action_unknown|gamepad_no_driver_windows|gamepad_no_permission|'
            r'gamepad_screen_unknown|mic_denied|mic_desc|mic_live|mic_no_driver|'
            r'notice_android_no_input|notice_mac_awdl|notice_mac_no_input|'
            r'notice_mac_no_screen|notice_mac_no_screen_input|pairing_hint|'
            r'privacy_unavailable_mac|problem_extension_unavailable|'
            r'problem_host_key_changed|problem_incompatible_update_app|'
            r'problem_pairing_required|problem_peer_incompatible_update_app|'
            r'problem_peer_incompatible_update_peer|problem_terminal_unavailable|'
            r'share_code_message|share_codes_message|share_intro_body|'
            r'update_auto_desc|update_found|update_installing|'
            r'update_problem_conflict|update_proxy_hint|update_restart_note|'
            r'update_up_to_date)"'
        ),
        reason="Android localization entries embed product name (Rete, or legacy Airhand); current keys allowlisted",
    ),
    AllowlistEntry(
        "client-locales-product-entries",
        "documented-legacy",
        "client/src/locales/*.ts",
        line_pattern=(
            r'"(?:about\.quit|about\.uninstall|about\.uninstallHint|app\.title|'
            r'autostart\.macHint|autostart\.notInstalled|autostart\.serviceHint|'
            r'autostart\.userHint|camera\.live|camera\.ready|camera\.screenLive|'
            r'camera\.screenReady|confirm\.close\.body|confirm\.quit\.title|'
            r'connect\.invalid|connect\.pairingHint|gamepad\.noDriverWindows|'
            r'gamepad\.noPermission|host\.elsewhere|host\.perm\.screen|mic\.noDevice|'
            r'mic\.noDriver|mic\.preparing|mic\.steamMissing|notice\.androidNoInput|'
            r'notice\.filesUnsupported|privacy\.unavailableMac|'
            r'privacySettings\.noDriver|privacySettings\.saverUsbDisabled|'
            r'privacySettings\.saverUsbHint|problem\.applicationUnavailable|'
            r'problem\.consoleLost|problem\.extensionUnavailable|'
            r'problem\.pairingRequired|problem\.terminalUnavailable|'
            r'server\.pinnedHint|session\.safetyHint|update\.installing|'
            r'update\.manualHint|update\.prefixHint|update\.problem\.noPermission|'
            r'update\.proxyHint|update\.restartHint|update\.upToDate|window\.close)"\s*:'
            r'|^\s*(?!(?:"[A-Za-z0-9_.-]+"\s*:))'
        ),
        reason="Web localization entries embed product name (Rete, or legacy Airhand); current keys allowlisted",
    ),
    AllowlistEntry(
        "desktop-info-plist-product-strings",
        "d4-persisted-os",
        "client/src-tauri/Info*.plist",
        line_pattern=r"(?:Airhand|airhand|Rete|rete)",
        reason="macOS Info.plist usage strings and persisted device names stay bilingual/legacy through M2",
    ),
    AllowlistEntry(
        "sign-update-legacy-compat",
        "documented-legacy",
        ".github/scripts/sign-update.mjs",
        literal="product_name",
        line_pattern=r"(?:Airhand|Rete)",
        reason="D6 legacy manifest/asset compatibility strings and comments",
    ),
    AllowlistEntry(
        "sign-update-service-identifier",
        "d4-persisted-os",
        ".github/scripts/sign-update.mjs",
        literal="service_identifier",
        line_pattern=r"(?:Airhand|Rete)",
        reason="D4 service/device identifier naming in update script comments",
    ),
    AllowlistEntry(
        "android-updater-legacy-compat",
        "documented-legacy",
        "android/app/src/main/java/app/airhand/android/core/Update.kt",
        literal="product_name",
        line_pattern=r"(?:Airhand|Rete)",
        reason="D6 legacy prefix helper and comments may mention Rete/Airhand",
    ),
    AllowlistEntry(
        "android-updater-legacy-service",
        "d4-persisted-os",
        "android/app/src/main/java/app/airhand/android/core/Update.kt",
        literal="service_identifier",
        line_pattern=r"(?:Airhand|Rete)",
        reason="D6 legacy prefix helper uses the legacy service/product word",
    ),
    AllowlistEntry(
        "ios-updater-legacy-compat",
        "documented-legacy",
        "ios/Airhand/Core/Updater.swift",
        literal="product_name",
        line_pattern=r"(?:Airhand|Rete)",
        reason="D6 legacy prefix helper and comments may mention Rete/Airhand",
    ),
    AllowlistEntry(
        "ios-updater-legacy-service",
        "d4-persisted-os",
        "ios/Airhand/Core/Updater.swift",
        literal="service_identifier",
        line_pattern=r"(?:Airhand|Rete)",
        reason="D6 legacy prefix helper uses the legacy service/product word",
    ),
    AllowlistEntry(
        "client-mic-device-name",
        "d4-persisted-os",
        "client/src/components/SessionView.tsx",
        literal="service_identifier",
        line_pattern=r"Airhand Microphone",
        reason="D4 persisted virtual microphone device name",
    ),
    AllowlistEntry(
        "desktop-config-legacy-translations",
        "documented-legacy",
        "client/src-tauri/src/config.rs",
        literal="service_identifier",
        line_pattern=r".*Airhand.*",
        reason="Bilingual config comments retain baseline Chinese lines (string guard) with legacy product word",
    ),
    AllowlistEntry(
        "desktop-tray-legacy-translations",
        "documented-legacy",
        "client/src-tauri/src/tray.rs",
        literal="service_identifier",
        line_pattern=r".*Airhand.*",
        reason="Bilingual tray menu strings retain baseline Chinese lines (string guard) with legacy product word",
    ),
    AllowlistEntry(
        "client-e2e-camera-device-name",
        "d4-persisted-os",
        "client/src-tauri/src/e2e.rs",
        literal="service_identifier",
        line_pattern=r"Airhand Camera",
        reason="D4 persisted virtual camera device name used by e2e harness",
    ),
)


# ---------------------------------------------------------------------------
# Base identity validation (mirrors Rust/JS W3 schema)
# ---------------------------------------------------------------------------

REVERSE_DNS_SEGMENT_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$")
SINGLE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SERVER_HOST_LABEL_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$")
ASSET_CHAR_RE = re.compile(r"^[A-Za-z0-9._-]$")
PLACEHOLDER_VERSION = "{version}"
PLACEHOLDER_TARGET = "{target}"
PLACEHOLDER_PROFILE = "{profile}"


def _control_char(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _windows_reserved_name(value: str) -> bool:
    base = value.split(".")[0].upper()
    if base in {"CON", "PRN", "AUX", "NUL"}:
        return True
    return len(base) == 4 and base[:3] in {"COM", "LPT"} and base[3] in "123456789"


def _validate_reverse_dns(field_name: str, value: str, errors: list[str]) -> None:
    if not value:
        errors.append(f"{field_name}: must not be empty")
        return
    if len(value) > 155:
        errors.append(f"{field_name}: exceeds 155 characters")
    segments = value.split(".")
    if len(segments) < 2 or not all(REVERSE_DNS_SEGMENT_RE.match(seg) for seg in segments):
        errors.append(f"{field_name}: invalid reverse-DNS identifier {value!r}")


def _validate_single_name(
    field_name: str, value: str, max_len: int, errors: list[str]
) -> None:
    if not value:
        errors.append(f"{field_name}: must not be empty")
        return
    if len(value) > max_len:
        errors.append(f"{field_name}: exceeds {max_len} characters")
    if not SINGLE_NAME_RE.match(value) or value.endswith("."):
        errors.append(f"{field_name}: invalid format {value!r}")
    if _windows_reserved_name(value):
        errors.append(f"{field_name}: uses reserved Windows device name {value!r}")


def _validate_default_server(value: str, errors: list[str]) -> None:
    if not value:
        errors.append("default_server: must not be empty")
        return
    if len(value) > 255:
        errors.append("default_server: exceeds 255 characters")
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F or ch in "/?#@" for ch in value):
        errors.append(f"default_server: invalid format {value!r}")
        return

    def validate_port(port: str) -> None:
        if not port.isdigit():
            errors.append(f"default_server: invalid port {port!r}")
            return
        number = int(port)
        if not 1 <= number <= 65535:
            errors.append(f"default_server: invalid port {port!r}")

    if value.startswith("["):
        if "]" not in value:
            errors.append(f"default_server: invalid format {value!r}")
            return
        host, after = value[1:].split("]", 1)
        if not host:
            errors.append("default_server: missing host")
            return
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            errors.append(f"default_server: invalid IPv6 host {host!r}")
        if after:
            if not after.startswith(":"):
                errors.append(f"default_server: invalid format {value!r}")
            else:
                validate_port(after[1:])
        return
    if value.count(":") > 1:
        errors.append(f"default_server: invalid format {value!r}")
        return
    host, sep, port = value.rpartition(":")
    if not sep:
        host, port = value, ""
    if not host:
        errors.append("default_server: missing host")
        return
    if sep:
        validate_port(port)
    if len(host) > 253:
        errors.append("default_server: host exceeds 253 characters")
    labels = host.split(".")
    if not labels or any(
        not label or len(label) > 63 or not SERVER_HOST_LABEL_RE.match(label)
        for label in labels
    ):
        errors.append(f"default_server: invalid host {host!r}")


def _validate_asset_template(value: str, errors: list[str]) -> None:
    field_name = "update_asset_name"
    if not value:
        errors.append(f"{field_name}: must not be empty")
        return
    if len(value) > 128:
        errors.append(f"{field_name}: exceeds 128 characters")
    if "/" in value or "\\" in value:
        errors.append(f"{field_name}: must not contain path separators")
    seen: list[str] = []
    index = 0
    previous_end: int | None = None
    while index < len(value):
        ch = value[index]
        if ch == "{":
            end = value.find("}", index)
            if end == -1:
                errors.append(f"{field_name}: unclosed placeholder in {value!r}")
                return
            placeholder = value[index : end + 1]
            allowed_placeholders = {
                PLACEHOLDER_VERSION, PLACEHOLDER_TARGET, PLACEHOLDER_PROFILE
            }
            if placeholder not in allowed_placeholders:
                errors.append(f"{field_name}: unknown placeholder {placeholder!r}")
            if placeholder in seen:
                errors.append(f"{field_name}: duplicate placeholder {placeholder!r}")
            placeholder_end = end + 1
            if previous_end == index:
                errors.append(f"{field_name}: adjacent placeholders")
            if placeholder == PLACEHOLDER_PROFILE:
                before_ok = index == 0 or value[index - 1] in "_."
                after_ok = placeholder_end == len(value) or value[placeholder_end] in "_."
                if not before_ok or not after_ok:
                    errors.append(
                        f"{field_name}: placeholder {PLACEHOLDER_PROFILE} must be "
                        "bounded by '_', '.', or an end"
                    )
            seen.append(placeholder)
            index = end + 1
            previous_end = index
        elif ASSET_CHAR_RE.match(ch):
            index += 1
            previous_end = None
        else:
            errors.append(f"{field_name}: invalid character {ch!r}")
            index += 1
            previous_end = None
    if PLACEHOLDER_VERSION not in seen:
        errors.append(f"{field_name}: missing {PLACEHOLDER_VERSION}")
    if PLACEHOLDER_TARGET not in seen:
        errors.append(f"{field_name}: missing {PLACEHOLDER_TARGET}")


def validate_base_identity(raw: object) -> tuple[dict | None, list[str]]:
    """Validate one parsed base identity document; returns (values, errors)."""
    errors: list[str] = []
    if not isinstance(raw, dict):
        return None, ["base identity: must be a JSON object"]
    unknown = sorted(set(raw) - BASE_IDENTITY_FIELD_SET)
    missing = [name for name in BASE_IDENTITY_FIELDS if name not in raw]
    if unknown:
        errors.append(f"base identity: unknown field(s): {', '.join(unknown)}")
    if missing:
        errors.append(f"base identity: missing field(s): {', '.join(missing)}")
    if errors:
        return None, errors

    schema_version = raw["schema_version"]
    if isinstance(schema_version, bool) or not isinstance(schema_version, int):
        errors.append("schema_version: must be an integer")
    elif schema_version != EXPECTED_SCHEMA_VERSION:
        errors.append(
            f"schema_version: expected {EXPECTED_SCHEMA_VERSION}, got {schema_version}"
        )

    string_fields = [name for name in BASE_IDENTITY_FIELDS if name != "schema_version"]
    for name in string_fields:
        value = raw[name]
        if not isinstance(value, str) or value.strip() == "":
            errors.append(f"{name}: must be a non-empty string")
            continue
        if _control_char(value):
            errors.append(f"{name}: contains a control character")
    if errors:
        return None, errors

    product_name = raw["product_name"]
    if len(product_name) > 64:
        errors.append("product_name: exceeds 64 characters")
    if product_name.strip() != product_name:
        errors.append("product_name: must not have leading or trailing whitespace")

    _validate_reverse_dns("bundle_id", raw["bundle_id"], errors)
    _validate_reverse_dns("application_id", raw["application_id"], errors)
    _validate_single_name("data_path", raw["data_path"], 64, errors)
    _validate_single_name("service_identifier", raw["service_identifier"], 128, errors)
    _validate_single_name(
        "virtual_device_identifier",
        raw["virtual_device_identifier"],
        128,
        errors,
    )
    _validate_default_server(raw["default_server"], errors)

    channel = raw["update_channel_prefix"]
    if len(channel) > 32:
        errors.append("update_channel_prefix: exceeds 32 characters")
    elif channel not in {"stable", "prerelease"}:
        errors.append(
            f"update_channel_prefix: must be stable or prerelease, got {channel!r}"
        )
    _validate_asset_template(raw["update_asset_name"], errors)

    if errors:
        return None, errors
    return {name: raw[name] for name in BASE_IDENTITY_FIELDS}, []


def load_base_identity(path: Path) -> tuple[dict | None, list[str]]:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        return None, [f"base identity: cannot read {path}: {exc}"]
    try:
        raw = json.loads(text)
    except json.JSONDecodeError as exc:
        return None, [f"base identity: invalid JSON in {path}: {exc}"]
    return validate_base_identity(raw)


def expected_base_identity_errors(identity: dict) -> list[str]:
    """Check the executed rename-gate base identity contract (D1/D4/D6)."""
    errors: list[str] = []
    for field_name, expected in EXPECTED_BASE_IDENTITY_VALUES.items():
        actual = identity.get(field_name)
        if actual != expected:
            errors.append(
                f"base identity: {field_name} {actual!r} does not match "
                f"executed rename gate value {expected!r}"
            )
    return errors


def derive_ios_bundle_id(bundle_id: str) -> str:
    segments = bundle_id.split(".")
    if len(segments) >= 2:
        segments[-1] = "ios"
        return ".".join(segments)
    return f"{bundle_id}.ios"


def derive_app_group(bundle_id: str) -> str:
    return f"group.{derive_ios_bundle_id(bundle_id)}"


def _profileless_template(template: str) -> str | None:
    """Remove the {profile} placeholder and one adjacent separator."""
    marker = PLACEHOLDER_PROFILE
    index = template.find(marker)
    if index == -1:
        return None
    if index > 0 and template[index - 1] in "_.":
        candidate = template[: index - 1] + template[index + len(marker) :]
    else:
        after = index + len(marker)
        if after < len(template) and template[after] in "_.":
            candidate = template[:index] + template[after + 1 :]
        else:
            return None
    return None if marker in candidate else candidate


def accepted_update_asset_templates(identity: dict) -> set[str]:
    """D6 canonical template plus explicit legacy Airhand/profile-less aliases."""
    canonical = identity["update_asset_name"]
    accepted = {canonical}
    product = identity["product_name"]
    legacy_variants: list[str] = []
    if product != LEGACY_PRODUCT_NAME and canonical.startswith(product):
        legacy_variants.append(
            LEGACY_PRODUCT_NAME + canonical[len(product) :]
        )
    else:
        legacy_variants.append(canonical)
    for template in list(legacy_variants):
        if PLACEHOLDER_PROFILE in template:
            profileless = _profileless_template(template)
            if profileless:
                accepted.add(profileless)
    accepted.update(legacy_variants)
    return accepted


def accepted_manifest_names(identity: dict) -> set[str]:
    """D6 canonical Rete manifest plus legacy Airhand compatibility manifest."""
    product = identity["product_name"]
    names = {f"{product}-update.json"}
    if product != LEGACY_PRODUCT_NAME:
        names.add(f"{LEGACY_PRODUCT_NAME}-update.json")
    return names


def accepted_staged_prefixes(identity: dict, kind: str) -> set[str]:
    """Update staging prefixes: canonical Rete and D6 legacy Airhand forms."""
    product = identity["product_name"]
    if kind == "update":
        prefixes = {f".{product}-update-"}
        if product != LEGACY_PRODUCT_NAME:
            prefixes.add(f".{LEGACY_PRODUCT_NAME}-update-")
        return prefixes
    prefixes = {f".{product}-old-"}
    if product != LEGACY_PRODUCT_NAME:
        prefixes.add(f".{LEGACY_PRODUCT_NAME}-old-")
    return prefixes


# ---------------------------------------------------------------------------
# Structural and derived-site checks
# ---------------------------------------------------------------------------


def _read_text(root: Path, rel: str, errors: list[str]) -> str | None:
    path = root / rel
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        errors.append(f"{rel}: cannot read: {exc}")
        return None


def check_tauri_fallback(root: Path, identity: dict) -> tuple[list[str], dict]:
    errors: list[str] = []
    rel = "client/src-tauri/tauri.conf.json"
    text = _read_text(root, rel, errors)
    details: dict = {"path": rel}
    if text is None:
        return errors, details
    try:
        config = json.loads(text)
    except json.JSONDecodeError as exc:
        return [f"{rel}: invalid JSON: {exc}"], details
    if not isinstance(config, dict):
        return [f"{rel}: must be a JSON object"], details
    expected_product = identity["product_name"]
    expected_identifier = identity["bundle_id"]
    actual_product = config.get("productName")
    actual_identifier = config.get("identifier")
    details.update(
        {
            "expected": {
                "productName": expected_product,
                "identifier": expected_identifier,
            },
            "actual": {
                "productName": actual_product,
                "identifier": actual_identifier,
            },
        }
    )
    if actual_product != expected_product:
        errors.append(
            f"{rel}: productName {actual_product!r} does not match "
            f"product_name {expected_product!r}"
        )
    if actual_identifier != expected_identifier:
        errors.append(
            f"{rel}: identifier {actual_identifier!r} does not match "
            f"bundle_id {expected_identifier!r}"
        )
    return errors, details


WHITE_LABEL_BASE_CONSTANTS = {
    "BASE_DISPLAY_NAME": "product_name",
    "BASE_BUNDLE_ID": "bundle_id",
    "BASE_APPLICATION_ID": "application_id",
    "BASE_DATA_PATH": "data_path",
    "BASE_SERVICE_IDENTIFIER": "service_identifier",
    "BASE_VIRTUAL_DEVICE_IDENTIFIER": "virtual_device_identifier",
    "BASE_DEFAULT_SERVER": "default_server",
    "BASE_UPDATE_CHANNEL_PREFIX": "update_channel_prefix",
    "BASE_UPDATE_ASSET_TEMPLATE": "update_asset_name",
}
REQUIRED_WHITE_LABEL_BASE_CONSTANTS = (
    "BASE_DISPLAY_NAME",
    "BASE_BUNDLE_ID",
    "BASE_APPLICATION_ID",
    "BASE_DATA_PATH",
    "BASE_SERVICE_IDENTIFIER",
    "BASE_VIRTUAL_DEVICE_IDENTIFIER",
)
WHITE_LABEL_BASE_CONST_RE = re.compile(
    r'pub(?:\([^)]*\))?\s+const\s+(BASE_[A-Z0-9_]+)\s*:\s*&str\s*=\s*"([^"]*)"\s*;'
)


def check_white_label_constants(root: Path, identity: dict) -> tuple[list[str], dict]:
    rel = WHITE_LABEL_REL
    errors: list[str] = []
    details: dict = {"path": rel}
    text = _read_text(root, rel, errors)
    if text is None:
        return errors, details
    found = {name: value for name, value in WHITE_LABEL_BASE_CONST_RE.findall(text)}
    details["constants"] = found
    details["required"] = list(REQUIRED_WHITE_LABEL_BASE_CONSTANTS)
    for name in REQUIRED_WHITE_LABEL_BASE_CONSTANTS:
        if name not in found:
            errors.append(f"{rel}: missing required constant {name}")
    for name, field_name in WHITE_LABEL_BASE_CONSTANTS.items():
        if name not in found:
            continue
        expected = identity[field_name]
        if found[name] != expected:
            errors.append(
                f"{rel}: {name} {found[name]!r} does not match "
                f"{field_name} {expected!r}"
            )
    for name in found:
        if name not in WHITE_LABEL_BASE_CONSTANTS:
            errors.append(
                f"{rel}: unrecognized BASE_* constant {name}; add it to the checker mapping"
            )
    return errors, details


def check_web_branding(root: Path, identity: dict, identity_path: Path) -> tuple[list[str], dict]:
    rel = "web/src/branding.rs"
    errors: list[str] = []
    details: dict = {"path": rel}
    text = _read_text(root, rel, errors)
    if text is None:
        return errors, details
    include_matches = re.findall(r'include_str!\(\s*"([^"]+)"\s*\)', text)
    identity_includes = [item for item in include_matches if item.endswith("build-identity.json")]
    details["includes"] = include_matches
    if not identity_includes:
        errors.append(f"{rel}: no include_str! reference to build-identity.json")
    else:
        resolved = (root / rel).parent / identity_includes[0]
        try:
            resolved = resolved.resolve()
        except OSError:
            resolved = resolved.absolute()
        if resolved != identity_path.resolve():
            errors.append(
                f"{rel}: includes {identity_includes[0]!r} ({resolved}), "
                f"expected {identity_path}"
            )
    struct_match = re.search(
        r"struct\s+RawBaseIdentity\s*\{(?P<body>[^}]*)\}", text, re.S
    )
    if not struct_match:
        errors.append(f"{rel}: RawBaseIdentity struct not found")
    else:
        fields = re.findall(
            r"^\s*(?:pub\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:",
            struct_match.group("body"),
            re.M,
        )
        details["raw_fields"] = fields
        field_set = set(fields)
        if field_set != BASE_IDENTITY_FIELD_SET:
            missing = sorted(BASE_IDENTITY_FIELD_SET - field_set)
            extra = sorted(field_set - BASE_IDENTITY_FIELD_SET)
            errors.append(
                f"{rel}: RawBaseIdentity fields differ from base schema "
                f"(missing={missing}, extra={extra})"
            )
    return errors, details


def check_mobile_resolver(
    root: Path, identity: dict, identity_path: Path
) -> tuple[list[str], dict]:
    del identity  # schema comparison uses BASE_IDENTITY_FIELD_SET
    rel = "scripts/mobile/white-label-config.mjs"
    errors: list[str] = []
    details: dict = {"path": rel}
    text = _read_text(root, rel, errors)
    if text is None:
        return errors, details

    relative_match = re.search(
        r'export\s+const\s+DEFAULT_BASE_IDENTITY_RELATIVE\s*=\s*"([^"]+)"', text
    )
    if not relative_match:
        errors.append(f"{rel}: DEFAULT_BASE_IDENTITY_RELATIVE not found")
    else:
        relative_value = relative_match.group(1)
        details["default_base_identity"] = relative_value
        resolved = (root / relative_value).resolve()
        if resolved != identity_path.resolve():
            errors.append(
                f"{rel}: DEFAULT_BASE_IDENTITY_RELATIVE {relative_value!r} "
                f"resolves to {resolved}, expected {identity_path}"
            )

    schema_match = re.search(
        r"export\s+const\s+BASE_IDENTITY_SCHEMA_VERSION\s*=\s*(\d+)", text
    )
    if not schema_match:
        errors.append(f"{rel}: BASE_IDENTITY_SCHEMA_VERSION not found")
    else:
        details["schema_version"] = int(schema_match.group(1))
        if int(schema_match.group(1)) != EXPECTED_SCHEMA_VERSION:
            errors.append(
                f"{rel}: BASE_IDENTITY_SCHEMA_VERSION {schema_match.group(1)} "
                f"does not match {EXPECTED_SCHEMA_VERSION}"
            )

    fields_match = re.search(
        r"const\s+BASE_IDENTITY_FIELDS\s*=\s*\[(?P<body>[\s\S]*?)\];", text
    )
    if not fields_match:
        errors.append(f"{rel}: BASE_IDENTITY_FIELDS not found")
    else:
        fields = re.findall(r'"([^"]+)"', fields_match.group("body"))
        details["base_identity_fields"] = fields
        if sorted(fields) != sorted(BASE_IDENTITY_FIELDS) or len(fields) != len(
            BASE_IDENTITY_FIELDS
        ):
            missing = sorted(set(BASE_IDENTITY_FIELDS) - set(fields))
            extra = sorted(set(fields) - set(BASE_IDENTITY_FIELD_SET))
            errors.append(
                f"{rel}: BASE_IDENTITY_FIELDS differs from base schema "
                f"(missing={missing}, extra={extra})"
            )

    derive_match = re.search(
        r"export\s+function\s+deriveIosBundleId\s*\([^)]*\)\s*\{(?P<body>[\s\S]*?)\n\}",
        text,
    )
    if not derive_match:
        errors.append(f"{rel}: deriveIosBundleId function not found")
    else:
        body = derive_match.group("body")
        details["derive_ios_bundle_id"] = "segments" in body and ".ios" in body
        if (
            'segments[segments.length - 1] = "ios"' not in body
            or "return `${bundleId}.ios`" not in body
        ):
            errors.append(
                f"{rel}: deriveIosBundleId no longer matches the checked derivation "
                "(replace final bundle segment with ios)"
            )
    return errors, details


def _yaml_scalar(raw: str) -> str:
    value = raw.strip()
    if not value:
        return ""
    if value[0] in "\"'":
        quote = value[0]
        end = value.find(quote, 1)
        if end != -1:
            return value[1:end]
    # Strip an unquoted YAML trailing comment.
    value = value.split(" #", 1)[0].strip()
    if len(value) >= 2 and value[0] in "\"'" and value[-1] == value[0]:
        return value[1:-1]
    return value


def _yaml_values(text: str, key: str) -> list[str]:
    pattern = re.compile(rf"^\s*{re.escape(key)}:\s*(.*)$", re.M)
    return [_yaml_scalar(match.group(1)) for match in pattern.finditer(text)]


def _yaml_values_any(text: str, keys: tuple[str, ...]) -> list[str]:
    values: list[str] = []
    for key in keys:
        values.extend(_yaml_values(text, key))
    return values


def _yaml_lists(text: str, key: str) -> list[list[str]]:
    pattern = re.compile(rf"^\s*{re.escape(key)}:.*\[([^\]]*)\]", re.M)
    values: list[list[str]] = []
    for match in pattern.finditer(text):
        body = match.group(1)
        items = [item.strip().strip("\"'") for item in body.split(",") if item.strip()]
        values.append(items)
    return values


def _check_all_values(
    errors: list[str],
    label: str,
    actual_values: list[str],
    expected: str,
    *,
    required: bool = True,
) -> None:
    if required and not actual_values:
        errors.append(f"{label}: not found (expected {expected!r})")
        return
    for actual in actual_values:
        if actual != expected:
            errors.append(f"{label}: {actual!r} does not match {expected!r}")


def _check_all_values_in(
    errors: list[str],
    label: str,
    actual_values: list[str],
    accepted: set[str],
    expected: str,
    *,
    required: bool = True,
) -> None:
    if required and not actual_values:
        errors.append(f"{label}: not found (expected {expected!r})")
        return
    for actual in actual_values:
        if actual not in accepted:
            errors.append(f"{label}: {actual!r} does not match {expected!r}")


def check_ios_derived(root: Path, identity: dict) -> tuple[list[str], dict]:
    ios_bundle = derive_ios_bundle_id(identity["bundle_id"])
    app_group = derive_app_group(identity["bundle_id"])
    errors: list[str] = []
    details: dict = {
        "expected": {
            "ios_bundle_id": ios_bundle,
            "app_group": app_group,
            "url_scheme": identity["data_path"],
            "display_name": identity["product_name"],
        }
    }

    rel = "ios/project.yml"
    text = _read_text(root, rel, errors)
    if text is not None:
        _check_all_values(
            errors,
            f"{rel}: AIRHAND_BUNDLE_ID",
            _yaml_values_any(text, ("AIRHAND_BUNDLE_ID", "RETE_BUNDLE_ID")),
            ios_bundle,
        )
        _check_all_values(
            errors,
            f"{rel}: AIRHAND_DISPLAY_NAME",
            _yaml_values_any(text, ("AIRHAND_DISPLAY_NAME", "RETE_DISPLAY_NAME")),
            identity["product_name"],
        )
        _check_all_values(
            errors,
            f"{rel}: AIRHAND_DATA_PATH",
            _yaml_values_any(text, ("AIRHAND_DATA_PATH", "RETE_DATA_PATH")),
            identity["data_path"],
        )
        _check_all_values(
            errors,
            f"{rel}: APP_GROUP",
            _yaml_values_any(text, ("APP_GROUP", "RETE_APP_GROUP")),
            app_group,
        )
        groups = _yaml_lists(text, "com.apple.security.application-groups")
        if not groups:
            errors.append(
                f"{rel}: com.apple.security.application-groups not found "
                f"(expected [{app_group!r}])"
            )
        for items in groups:
            if items != [app_group]:
                errors.append(
                    f"{rel}: application group list {items!r} does not match "
                    f"[{app_group!r}]"
                )
        schemes = _yaml_lists(text, "CFBundleURLSchemes")
        if not schemes:
            errors.append(
                f"{rel}: CFBundleURLSchemes not found "
                f"(expected [{identity['data_path']!r}])"
            )
        for items in schemes:
            if items != [identity["data_path"]]:
                errors.append(
                    f"{rel}: CFBundleURLSchemes {items!r} does not match "
                    f"[{identity['data_path']!r}]"
                )

    rel = "ios/Shared/SharedStore.swift"
    text = _read_text(root, rel, errors)
    if text is not None:
        match = re.search(
            r'(?:Airhand|Rete)AppGroup[\s\S]{0,240}?\?\?\s*"([^"]+)"', text
        )
        if not match:
            errors.append(f"{rel}: App Group fallback not found")
        else:
            app_group_fallback = match.group(1)
            details["shared_store_app_group"] = app_group_fallback
            if app_group_fallback != app_group:
                errors.append(
                    f"{rel}: App Group fallback {app_group_fallback!r} does not "
                    f"match {app_group!r}"
                )

    rel = "ios/Airhand/Core/AppModel.swift"
    text = _read_text(root, rel, errors)
    if text is not None:
        schemes = re.findall(r'url\.scheme\s*==\s*"([^"]+)"', text)
        _check_all_values(
            errors,
            f"{rel}: URL scheme",
            schemes,
            identity["data_path"],
        )

    rel = "ios/Airhand/UI/ShareView.swift"
    text = _read_text(root, rel, errors)
    if text is not None:
        match = re.search(
            r'(?:Airhand|Rete)BroadcastExtension[\s\S]{0,240}?\?\?\s*"([^"]+)"',
            text,
        )
        expected_broadcast = f"{ios_bundle}.broadcast"
        if not match:
            errors.append(f"{rel}: broadcast extension fallback not found")
        else:
            fallback = match.group(1)
            details["share_view_broadcast_fallback"] = fallback
            if fallback != expected_broadcast:
                errors.append(
                    f"{rel}: broadcast extension fallback {fallback!r} does not "
                    f"match {expected_broadcast!r}"
                )

    rel = "ios/Airhand/Core/Updater.swift"
    text = _read_text(root, rel, errors)
    if text is not None:
        templates = re.findall(r'static\s+let\s+baseTemplate\s*=\s*"([^"]+)"', text)
        _check_all_values_in(
            errors,
            f"{rel}: baseTemplate",
            templates,
            accepted_update_asset_templates(identity),
            identity["update_asset_name"],
        )
    return errors, details


MANIFEST_LITERAL_RE = re.compile(r"([A-Za-z0-9_.-]*update[A-Za-z0-9_.-]*\.json)")


def _find_manifest_literals(text: str) -> list[str]:
    return MANIFEST_LITERAL_RE.findall(text)


def check_android_derived(root: Path, identity: dict) -> tuple[list[str], dict]:
    manifest_names = accepted_manifest_names(identity)
    manifest_name = f"{identity['product_name']}-update.json"
    errors: list[str] = []
    details: dict = {
        "expected": {
            "namespace": identity["application_id"],
            "debug_suffix": ".debug",
            "archive_name": f"{identity['product_name']}-$appVersion",
            "base_template": identity["update_asset_name"],
            "manifest": manifest_name,
            "accepted_manifests": sorted(manifest_names),
        }
    }

    rel = "android/app/build.gradle.kts"
    text = _read_text(root, rel, errors)
    if text is not None:
        namespaces = re.findall(r'^\s*namespace\s*=\s*"([^"]+)"', text, re.M)
        _check_all_values(
            errors,
            f"{rel}: namespace",
            namespaces,
            identity["application_id"],
        )
        suffixes = re.findall(r'^\s*applicationIdSuffix\s*=\s*"([^"]+)"', text, re.M)
        _check_all_values(
            errors,
            f"{rel}: applicationIdSuffix",
            suffixes,
            ".debug",
        )
        archives = re.findall(r'archivesName\.set\("([^"]+)"\)', text)
        expected_archive = f"{identity['product_name']}-$appVersion"
        if not archives:
            errors.append(
                f"{rel}: archivesName.set(...) not found (expected {expected_archive!r})"
            )
        for archive in archives:
            if archive != expected_archive:
                errors.append(
                    f"{rel}: archivesName {archive!r} does not match "
                    f"{expected_archive!r}"
                )

    rel = "android/app/src/main/java/app/airhand/android/core/Update.kt"
    text = _read_text(root, rel, errors)
    if text is not None:
        templates = re.findall(
            r'const\s+val\s+BASE_TEMPLATE\s*=\s*"([^"]+)"', text
        )
        _check_all_values_in(
            errors,
            f"{rel}: BASE_TEMPLATE",
            templates,
            accepted_update_asset_templates(identity),
            identity["update_asset_name"],
        )
        manifests = _find_manifest_literals(text)
        _check_all_values_in(
            errors,
            f"{rel}: update manifest",
            manifests,
            manifest_names,
            manifest_name,
        )
    return errors, details


def check_release_derived(root: Path, identity: dict) -> tuple[list[str], dict]:
    manifest_names = accepted_manifest_names(identity)
    manifest_name = f"{identity['product_name']}-update.json"
    product = identity["product_name"]
    expected_prefix = identity["update_asset_name"].split(PLACEHOLDER_VERSION, 1)[0]
    accepted_prefixes = {expected_prefix}
    if product != LEGACY_PRODUCT_NAME:
        accepted_prefixes.add(f"{LEGACY_PRODUCT_NAME}_")
    accepted_staged = accepted_staged_prefixes(identity, "update")
    accepted_old = accepted_staged_prefixes(identity, "old")
    expected_staged = f".{product}-update-"
    expected_old = f".{product}-old-"
    errors: list[str] = []
    details: dict = {
        "expected": {
            "manifest": manifest_name,
            "accepted_manifests": sorted(manifest_names),
            "artifact_prefix": expected_prefix,
            "accepted_artifact_prefixes": sorted(accepted_prefixes),
            "staged_prefix": expected_staged,
            "old_prefix": expected_old,
        }
    }

    rel = ".github/scripts/sign-update.mjs"
    text = _read_text(root, rel, errors)
    if text is not None:
        manifests = _find_manifest_literals(text)
        _check_all_values_in(
            errors, f"{rel}: update manifest", manifests, manifest_names, manifest_name
        )
        identity_seen = re.search(
            r'new URL\(\s*"([^"]*build-identity\.json)"\s*,\s*import\.meta\.url\s*\)',
            text,
        )
        if not identity_seen:
            errors.append(f"{rel}: build-identity.json source reference not found")

    rel = ".github/workflows/release.yml"
    text = _read_text(root, rel, errors)
    if text is not None:
        prefixes = re.findall(
            r"(?<![A-Za-z0-9_-])([A-Za-z0-9._-]+?)\$\{(?:VERSION|v|version)\}_",
            text,
        )
        client_prefixes = [
            prefix
            for prefix in prefixes
            if prefix.startswith(product)
            or (
                product != LEGACY_PRODUCT_NAME
                and prefix.startswith(LEGACY_PRODUCT_NAME)
            )
        ]
        details["release_prefixes_seen"] = sorted(set(prefixes))
        if expected_prefix not in client_prefixes:
            errors.append(
                f"{rel}: no client artifact prefix matching {expected_prefix!r} found"
            )
        for prefix in client_prefixes:
            if prefix not in accepted_prefixes:
                errors.append(
                    f"{rel}: artifact prefix {prefix!r} does not match "
                    f"update_asset_name prefix {expected_prefix!r}"
                )
        manifests = _find_manifest_literals(text)
        for manifest in manifests:
            if manifest not in manifest_names:
                errors.append(
                    f"{rel}: update manifest {manifest!r} does not match "
                    f"{manifest_name!r}"
                )

    rel = "client/src-tauri/src/update/install.rs"
    text = _read_text(root, rel, errors)
    if text is not None:
        manifests = _find_manifest_literals(text)
        _check_all_values_in(
            errors, f"{rel}: update manifest", manifests, manifest_names, manifest_name
        )
        staged = re.findall(r'const\s+STAGED\s*:\s*&str\s*=\s*"([^"]+)"', text)
        _check_all_values_in(
            errors, f"{rel}: STAGED prefix", staged, accepted_staged, expected_staged
        )
        old = re.findall(r'const\s+OLD\s*:\s*&str\s*=\s*"([^"]+)"', text)
        _check_all_values_in(
            errors, f"{rel}: OLD prefix", old, accepted_old, expected_old
        )
    return errors, details


# ---------------------------------------------------------------------------
# Repository scan for unexpected hardcoded literals
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class LiteralPattern:
    id: str
    label: str
    regex: Pattern[str]
    expected: str
    # Optional repo-relative path patterns; when set, the pattern only applies
    # to matching files (used for localization resource scans).
    paths: tuple[str, ...] = ()


@dataclass(frozen=True)
class FrozenPattern:
    entry: AllowlistEntry
    regex: Pattern[str]


@dataclass
class MatchSample:
    path: str
    line: int
    column: int
    literal: str
    text: str
    label: str

    def to_json(self) -> dict:
        return {
            "path": self.path,
            "line": self.line,
            "column": self.column,
            "literal": self.literal,
            "text": self.text,
            "label": self.label,
        }


@dataclass
class ScanResult:
    scanned_files: int = 0
    allowlisted_files: int = 0
    binary_files_skipped: int = 0
    allowed_occurrences: int = 0
    allowed_by_category: dict[str, int] = field(default_factory=dict)
    allowed_by_entry: dict[str, int] = field(default_factory=dict)
    file_hits_by_entry: dict[str, int] = field(default_factory=dict)
    frozen_occurrences: int = 0
    frozen_by_token: dict[str, int] = field(default_factory=dict)
    frozen_samples: list[MatchSample] = field(default_factory=list)
    unexpected_occurrences: int = 0
    unexpected_samples: list[MatchSample] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    def add_allowed(self, entry: AllowlistEntry) -> None:
        self.allowed_occurrences += 1
        self.allowed_by_category[entry.category] = (
            self.allowed_by_category.get(entry.category, 0) + 1
        )
        self.allowed_by_entry[entry.id] = self.allowed_by_entry.get(entry.id, 0) + 1

    def add_frozen(self, entry: AllowlistEntry, sample: MatchSample, max_samples: int) -> None:
        self.frozen_occurrences += 1
        token = entry.token or ""
        self.frozen_by_token[token] = self.frozen_by_token.get(token, 0) + 1
        if len(self.frozen_samples) < max_samples:
            self.frozen_samples.append(sample)

    def add_unexpected(self, sample: MatchSample, max_samples: int) -> None:
        self.unexpected_occurrences += 1
        if len(self.unexpected_samples) < max_samples:
            self.unexpected_samples.append(sample)

    def to_json(self) -> dict:
        return {
            "scanned_files": self.scanned_files,
            "allowlisted_files": self.allowlisted_files,
            "binary_files_skipped": self.binary_files_skipped,
            "allowed_occurrences": self.allowed_occurrences,
            "allowed_by_category": dict(sorted(self.allowed_by_category.items())),
            "allowed_by_entry": dict(sorted(self.allowed_by_entry.items())),
            "file_hits_by_entry": dict(sorted(self.file_hits_by_entry.items())),
            "frozen_occurrences": self.frozen_occurrences,
            "frozen_by_token": dict(sorted(self.frozen_by_token.items())),
            "frozen_samples": [sample.to_json() for sample in self.frozen_samples],
            "unexpected_occurrences": self.unexpected_occurrences,
            "unexpected_samples": [sample.to_json() for sample in self.unexpected_samples],
            "errors": list(self.errors),
        }


def _boundary_token(token: str) -> Pattern[str]:
    return re.compile(r"(?<![A-Za-z0-9_])" + re.escape(token) + r"(?![A-Za-z0-9_])")


def build_frozen_patterns(allowlist: tuple[AllowlistEntry, ...]) -> list[FrozenPattern]:
    entries = [entry for entry in allowlist if entry.category == "frozen-wire" and entry.token]
    entries.sort(key=lambda entry: len(entry.token or ""), reverse=True)
    return [
        FrozenPattern(entry=entry, regex=_boundary_token(entry.token or ""))
        for entry in entries
    ]


LOCALIZATION_PRODUCT_PATHS = (
    "ios/Shared/L10n.swift",
    "ios/*/*.lproj/*.strings",
    "android/app/src/main/res/values*/strings.xml",
    "client/src/locales/*.ts",
)


def build_literal_patterns(identity: dict) -> tuple[LiteralPattern, ...]:
    product = identity["product_name"]
    bundle_id = identity["bundle_id"]
    application_id = identity["application_id"]
    data_path = identity["data_path"]
    service_identifier = identity["service_identifier"]
    update_channel_prefix = identity["update_channel_prefix"]
    ios_bundle = derive_ios_bundle_id(bundle_id)
    app_group = derive_app_group(bundle_id)
    virtual_device = identity["virtual_device_identifier"]
    default_server = identity["default_server"]
    asset_template = identity["update_asset_name"]
    manifest = f"{product}-update.json"
    release_prefix = asset_template.split(PLACEHOLDER_VERSION, 1)[0]

    product_keys = (
        r"(?:fallback[_-]?product[_-]?name|product[_-]?name|"
        r"(?:base|rete|airhand)[_-]?display[_-]?name|display[_-]?name|"
        r"cfbundledisplayname|app[_-]?name)"
    )
    product_re = re.compile(
        r'(?i)(?<![A-Za-z0-9_])["\']?'
        + product_keys
        + r'["\']?\s*(?::|=)\s*(?:&\s*str\s*=\s*)?["\']?'
        + re.escape(product)
        + r'(?![A-Za-z0-9_.-])'
    )
    # Fallback/ternary/default/realm-style bare literal: `?? "Rete"`,
    # `? "Rete" :`, `: "Rete"`, `= "Rete"` (default parameters and
    # config/realm fields), `{ "Rete" }`, `return "Rete"`, or a function
    # argument such as `appendingPathComponent("Rete")` / `listOf(..., "Rete")`.
    product_literal_re = re.compile(
        r'(?:\?\?|\?:|[=?:|(,{]|->|\breturn\b|\belse\b)\s*["\']'
        + re.escape(product)
        + r'["\'](?![A-Za-z0-9_-])'
    )
    # Quoted strings that start with the product name (Basic auth realm error
    # messages, `User-Agent: Rete/<version> ...` header templates, etc.).
    product_prefix_re = re.compile(
        r'["\']' + re.escape(product) + r"(?:/|:)"
    )
    # Localized UI resources legitimately embed the product name in prose.
    # Restrict the embedded-token pattern to those resource files and keep
    # current entries allowlisted explicitly by key.
    localization_product_re = re.compile(
        r"(?<![A-Za-z0-9_.-])" + re.escape(product) + r"(?![A-Za-z0-9_-])"
    )
    data_path_key_re = re.compile(
        r'(?i)(?<![A-Za-z0-9_])(?:[A-Za-z0-9]+_)*["\']?data[_-]?path["\']?'
        r'\s*(?::|=)\s*(?:&\s*str\s*=\s*)?["\']?'
        + re.escape(data_path)
        + r'(?![A-Za-z0-9_.-])'
    )
    data_path_quoted_re = re.compile(
        r'(?<=["\'])'
        + re.escape(data_path)
        + r'(?=["\'])'
    )
    service_key_re = re.compile(
        r'(?i)(?<![A-Za-z0-9_])(?:[A-Za-z0-9]+_)*["\']?service[_-]?identifier["\']?'
        r'\s*(?::|=)\s*(?:&\s*str\s*=\s*)?["\']?'
        + re.escape(service_identifier)
        + r'(?![A-Za-z0-9_.-])'
    )
    channel_key_re = re.compile(
        r'(?i)(?<![A-Za-z0-9_])[A-Za-z0-9_]*["\']?update[_-]?channel'
        r'(?:[_-]?prefix)?["\']?\s*(?::|=)\s*(?:&\s*str\s*=\s*)?["\']?'
        + re.escape(update_channel_prefix)
        + r'(?![A-Za-z0-9_.-])'
    )

    def token_re(value: str) -> Pattern[str]:
        return re.compile(
            r"(?<![A-Za-z0-9_.-])" + re.escape(value) + r"(?![A-Za-z0-9_-])"
        )

    patterns: list[LiteralPattern] = [
        LiteralPattern(
            "bundle_id", "desktop bundle identifier", token_re(bundle_id), bundle_id
        ),
        LiteralPattern(
            "application_id",
            "Android application identifier",
            token_re(application_id),
            application_id,
        ),
        LiteralPattern(
            "ios_bundle_id", "iOS bundle identifier", token_re(ios_bundle), ios_bundle
        ),
        LiteralPattern(
            "app_group", "iOS App Group identifier", token_re(app_group), app_group
        ),
        LiteralPattern(
            "virtual_device_identifier",
            "virtual display device identifier",
            token_re(virtual_device),
            virtual_device,
        ),
        LiteralPattern(
            "default_server",
            "default relay server literal",
            token_re(default_server),
            default_server,
        ),
        LiteralPattern(
            "update_asset_name",
            "update asset name template",
            token_re(asset_template),
            asset_template,
        ),
        LiteralPattern(
            "update_manifest",
            "update manifest filename",
            token_re(manifest),
            manifest,
        ),
        LiteralPattern(
            "release_artifact_prefix",
            "release artifact name prefix",
            re.compile(
                r"(?<![A-Za-z0-9_-])"
                + re.escape(release_prefix)
                + r"\$\{(?:VERSION|v|version)\}_"
            ),
            release_prefix,
        ),
        LiteralPattern(
            "data_path",
            "hardcoded data path or URL scheme",
            data_path_key_re,
            data_path,
        ),
        LiteralPattern(
            "data_path",
            "quoted data path or URL scheme literal",
            data_path_quoted_re,
            data_path,
        ),
    ]
    if service_identifier != product:
        patterns.append(
            LiteralPattern(
                "service_identifier",
                "service identifier",
                token_re(service_identifier),
                service_identifier,
            )
        )
    else:
        patterns.append(
            LiteralPattern(
                "service_identifier",
                "hardcoded service identifier",
                service_key_re,
                service_identifier,
            )
        )
    patterns.extend(
        (
            LiteralPattern(
                "update_channel_prefix",
                "hardcoded update channel prefix",
                channel_key_re,
                update_channel_prefix,
            ),
            LiteralPattern(
                "product_name",
                "hardcoded product name in identity setting",
                product_re,
                product,
            ),
            LiteralPattern(
                "product_name",
                "hardcoded product name literal in fallback/default/argument",
                product_literal_re,
                product,
            ),
            LiteralPattern(
                "product_name",
                "hardcoded product name in message/User-Agent literal",
                product_prefix_re,
                product,
            ),
            LiteralPattern(
                "product_name",
                "hardcoded product name in localization resource",
                localization_product_re,
                product,
                paths=LOCALIZATION_PRODUCT_PATHS,
            ),
        )
    )
    return tuple(patterns)


def _is_binary_suffix(path: Path) -> bool:
    return path.suffix.lower() in BINARY_SUFFIXES


def _is_excluded_dir(rel_dir: str, name: str) -> bool:
    if name in EXCLUDED_DIR_NAMES:
        return True
    rel_child = f"{rel_dir}/{name}" if rel_dir else name
    return rel_child in EXCLUDED_RELATIVE_DIRS


def _is_comment_only(line: str, suffix: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return True
    if stripped.startswith("//") or stripped.startswith("/*") or stripped.startswith("*"):
        return True
    if stripped.startswith("<!--") or stripped.startswith("--"):
        return True
    if (
        stripped.startswith("#")
        and not stripped.startswith("#[")
        and not stripped.startswith("#!")
    ):
        return True
    if suffix in {".nsh", ".nsi"} and stripped.startswith(";"):
        return True
    return False


def _rust_production_mask(lines: list[str]) -> list[bool]:
    """Mark lines that are outside Rust ``#[cfg(test)]`` items.

    Inline test modules/functions (``#[cfg(test)] mod tests { ... }``) are
    masked through their balanced closing brace. Out-of-line declarations
    (``#[cfg(test)] mod tests;``) have no body, so only the declaration line is
    masked; scanning resumes immediately afterwards instead of swallowing
    production code up to the next unrelated balanced brace. Nested inline
    ``#[cfg(test)]`` modules remain masked because scanning continues for
    further attributes after each item.
    """
    mask = [True] * len(lines)
    index = 0
    attr_re = re.compile(r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]")
    attr_line_re = re.compile(r"^\s*#\s*\[.*\]\s*$")
    item_re = re.compile(
        r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)?(?:mod|fn|impl)\b"
    )
    while index < len(lines):
        match = attr_re.search(lines[index])
        if not match:
            index += 1
            continue
        # Support both `#[cfg(test)] mod tests;` (same line) and an attribute
        # line followed by blank/attribute lines and the item declaration.
        remainder = lines[index][match.end() :]
        if remainder.strip():
            item_index = index
            start_column = match.end()
        else:
            item_index = index + 1
            while item_index < len(lines) and (
                not lines[item_index].strip()
                or attr_line_re.match(lines[item_index])
            ):
                item_index += 1
            if item_index >= len(lines):
                index += 1
                continue
            start_column = 0
        if not item_re.match(lines[item_index][start_column:]):
            index += 1
            continue
        for attr_index in range(index, item_index):
            mask[attr_index] = False
        depth = 0
        found_brace = False
        terminated = False
        cursor = item_index
        raw_hashes: int | None = None
        in_block_comment = False
        while cursor < len(lines):
            segment = lines[cursor]
            i = start_column if cursor == item_index else 0
            while i < len(segment):
                if raw_hashes is not None:
                    if segment[i] == '"':
                        j = i + 1
                        hashes = 0
                        while (
                            j < len(segment)
                            and segment[j] == "#"
                            and hashes < raw_hashes
                        ):
                            hashes += 1
                            j += 1
                        if hashes == raw_hashes:
                            raw_hashes = None
                            i = j
                            continue
                    i += 1
                    continue
                if in_block_comment:
                    end = segment.find("*/", i)
                    if end == -1:
                        break
                    in_block_comment = False
                    i = end + 2
                    continue
                ch = segment[i]
                raw_prefix = 0
                if ch == "r":
                    raw_prefix = 1
                elif ch == "b" and i + 1 < len(segment) and segment[i + 1] == "r":
                    raw_prefix = 2
                if raw_prefix:
                    j = i + raw_prefix
                    hashes = 0
                    while j < len(segment) and segment[j] == "#":
                        hashes += 1
                        j += 1
                    if j < len(segment) and segment[j] == '"':
                        raw_hashes = hashes
                        i = j + 1
                        continue
                if ch == '"':
                    i += 1
                    while i < len(segment):
                        if segment[i] == "\\":
                            i += 2
                            continue
                        if segment[i] == '"':
                            i += 1
                            break
                        i += 1
                    continue
                if ch == "'":
                    if (
                        i + 2 < len(segment)
                        and segment[i + 1] != "\\"
                        and segment[i + 2] == "'"
                    ):
                        i += 3
                        continue
                    if i + 1 < len(segment) and segment[i + 1] == "\\":
                        end = segment.find("'", i + 2)
                        if end != -1 and end - i <= 6:
                            i = end + 1
                            continue
                    i += 1
                    continue
                if segment.startswith("//", i):
                    break
                if segment.startswith("/*", i):
                    in_block_comment = True
                    i += 2
                    continue
                if ch == "{":
                    depth += 1
                    found_brace = True
                elif ch == "}":
                    depth -= 1
                elif ch == ";" and not found_brace and depth == 0:
                    terminated = True
                    i += 1
                    break
                i += 1
            mask[cursor] = False
            if terminated or (found_brace and depth <= 0):
                break
            cursor += 1
        mask[index] = False
        index = max(cursor, index) + 1
    return mask


def _allowlist_entry_matches(
    entry: AllowlistEntry,
    rel_path: str,
    literal_id: str,
    match_text: str,
    line: str,
) -> bool:
    if not fnmatch.fnmatchcase(rel_path, entry.path):
        return False
    if entry.literal is not None and entry.literal != literal_id:
        return False
    if entry.token is not None and entry.token != match_text:
        return False
    if entry.line_pattern is not None and not re.search(entry.line_pattern, line):
        return False
    return True


def scan_repository(
    root: Path,
    identity: dict,
    *,
    max_samples: int = 5,
    allowlist: tuple[AllowlistEntry, ...] = ALLOWLIST,
) -> ScanResult:
    result = ScanResult()
    if not root.exists():
        result.errors.append(f"repository root does not exist: {root}")
        return result
    if not root.is_dir():
        result.errors.append(f"repository root is not a directory: {root}")
        return result

    literal_patterns = build_literal_patterns(identity)
    frozen_patterns = build_frozen_patterns(allowlist)
    whole_file_entries = [entry for entry in allowlist if entry.whole_file]
    line_entries = [entry for entry in allowlist if not entry.whole_file]

    def on_walk_error(exc: OSError) -> None:
        result.errors.append(f"walk error under {root}: {exc}")

    for dirpath, dirnames, filenames in os.walk(
        root, onerror=on_walk_error, followlinks=False
    ):
        rel_dir_path = Path(dirpath).relative_to(root).as_posix()
        rel_dir = "" if rel_dir_path == "." else rel_dir_path
        dirnames[:] = sorted(
            name for name in dirnames if not _is_excluded_dir(rel_dir, name)
        )
        for filename in sorted(filenames):
            path = Path(dirpath) / filename
            if path.is_symlink():
                continue
            if _is_binary_suffix(path):
                result.binary_files_skipped += 1
                continue
            rel = path.relative_to(root).as_posix()
            whole_entry = next(
                (
                    entry
                    for entry in whole_file_entries
                    if fnmatch.fnmatchcase(rel, entry.path)
                ),
                None,
            )
            if whole_entry is not None:
                result.allowlisted_files += 1
                result.file_hits_by_entry[whole_entry.id] = (
                    result.file_hits_by_entry.get(whole_entry.id, 0) + 1
                )
                continue
            try:
                with path.open("rb") as probe:
                    prefix = probe.read(BINARY_PROBE_BYTES)
            except OSError as exc:
                result.errors.append(f"cannot read {path}: {exc}")
                continue
            if b"\x00" in prefix:
                result.binary_files_skipped += 1
                continue
            try:
                with path.open("r", encoding="utf-8", errors="replace") as text_stream:
                    lines = text_stream.read().splitlines()
            except OSError as exc:
                result.errors.append(f"cannot read {path}: {exc}")
                continue
            result.scanned_files += 1
            suffix = path.suffix.lower()
            production_mask = (
                _rust_production_mask(lines) if suffix == ".rs" else [True] * len(lines)
            )
            in_block_comment = False
            for lineno, line in enumerate(lines, 1):
                if not production_mask[lineno - 1]:
                    continue
                stripped = line.strip()
                if in_block_comment:
                    if "*/" in stripped or "-->" in stripped:
                        in_block_comment = False
                    continue
                if ("/*" in line and "*/" not in line) or (
                    "<!--" in line and "-->" not in line
                ):
                    in_block_comment = True
                if _is_comment_only(line, suffix):
                    continue

                # Frozen wire/persisted strings are reported as allowed.
                frozen_candidates: list[tuple[int, int, FrozenPattern]] = []
                for frozen in frozen_patterns:
                    for match in frozen.regex.finditer(line):
                        frozen_candidates.append(
                            (match.start(), match.end(), frozen)
                        )
                frozen_candidates.sort(
                    key=lambda item: (-(item[1] - item[0]), item[0])
                )
                selected_frozen: list[tuple[int, int, FrozenPattern]] = []
                for start, end, frozen in frozen_candidates:
                    if any(
                        start < kept_end and kept_start < end
                        for kept_start, kept_end, _ in selected_frozen
                    ):
                        continue
                    selected_frozen.append((start, end, frozen))
                selected_frozen.sort(key=lambda item: item[0])
                for start, end, frozen in selected_frozen:
                    sample = MatchSample(
                        path=rel,
                        line=lineno,
                        column=start + 1,
                        literal="frozen",
                        text=line[start:end],
                        label=f"frozen wire string ({frozen.entry.id})",
                    )
                    result.add_frozen(frozen.entry, sample, max_samples)

                # Base identity literal matches. Spans already reported as
                # frozen wire strings or claimed by a more specific pattern
                # are not double-counted.
                claimed_spans = [
                    (kept_start, kept_end)
                    for kept_start, kept_end, _ in selected_frozen
                ]
                for pattern in literal_patterns:
                    if pattern.paths and not any(
                        fnmatch.fnmatchcase(rel, path_pattern)
                        for path_pattern in pattern.paths
                    ):
                        continue
                    for match in pattern.regex.finditer(line):
                        start, end = match.start(), match.end()
                        if end == start:
                            continue
                        if any(
                            start < claimed_end and claimed_start < end
                            for claimed_start, claimed_end in claimed_spans
                        ):
                            continue
                        claimed_spans.append((start, end))
                        text = (
                            pattern.expected
                            if pattern.id
                            in {
                                "product_name",
                                "service_identifier",
                                "data_path",
                                "update_channel_prefix",
                            }
                            else match.group(0)
                        )
                        sample = MatchSample(
                            path=rel,
                            line=lineno,
                            column=start + 1,
                            literal=pattern.id,
                            text=text,
                            label=pattern.label,
                        )
                        allow_entry = next(
                            (
                                entry
                                for entry in line_entries
                                if _allowlist_entry_matches(
                                    entry, rel, pattern.id, match.group(0), line
                                )
                            ),
                            None,
                        )
                        if allow_entry is not None:
                            result.add_allowed(allow_entry)
                        else:
                            result.add_unexpected(sample, max_samples)
    return result


# ---------------------------------------------------------------------------
# Orchestration and output
# ---------------------------------------------------------------------------


@dataclass
class CheckResult:
    id: str
    title: str
    errors: list[str] = field(default_factory=list)
    details: dict = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return not self.errors

    def to_json(self) -> dict:
        return {
            "id": self.id,
            "title": self.title,
            "ok": self.ok,
            "errors": list(self.errors),
            "details": self.details,
        }


@dataclass
class PreflightResult:
    root: Path
    identity_path: Path
    check_mode: bool
    max_samples: int
    identity: dict | None = None
    checks: list[CheckResult] = field(default_factory=list)
    scan: ScanResult | None = None
    allowlist: tuple[AllowlistEntry, ...] = ALLOWLIST
    skipped_due_to_identity_error: bool = False

    @property
    def errors(self) -> list[str]:
        collected: list[str] = []
        for check in self.checks:
            collected.extend(check.errors)
        if self.scan is not None:
            collected.extend(self.scan.errors)
        return collected

    @property
    def unexpected_occurrences(self) -> int:
        return self.scan.unexpected_occurrences if self.scan is not None else 0

    @property
    def ok(self) -> bool:
        if self.errors:
            return False
        if self.check_mode and self.unexpected_occurrences > 0:
            return False
        return True

    def summary(self) -> dict:
        errors = self.errors
        return {
            "checks_total": len(self.checks),
            "checks_failed": sum(1 for check in self.checks if not check.ok),
            "errors": len(errors),
            "scanned_files": self.scan.scanned_files if self.scan else 0,
            "allowlisted_files": self.scan.allowlisted_files if self.scan else 0,
            "allowed_occurrences": (
                self.scan.allowed_occurrences if self.scan else 0
            ),
            "frozen_wire_occurrences": (
                self.scan.frozen_occurrences if self.scan else 0
            ),
            "unexpected_occurrences": self.unexpected_occurrences,
            "skipped_due_to_identity_error": self.skipped_due_to_identity_error,
            "mode": "check" if self.check_mode else "informational",
        }

    def to_json(self) -> dict:
        allowlist_by_category: dict[str, int] = {}
        for entry in self.allowlist:
            allowlist_by_category[entry.category] = (
                allowlist_by_category.get(entry.category, 0) + 1
            )
        return {
            "schema_version": 1,
            "ok": self.ok,
            "check_mode": self.check_mode,
            "root": str(self.root),
            "identity": {
                "path": _display_path(self.identity_path, self.root),
                "values": self.identity,
            },
            "checks": [check.to_json() for check in self.checks],
            "scan": self.scan.to_json() if self.scan is not None else None,
            "allowlist": {
                "entry_count": len(self.allowlist),
                "categories": dict(sorted(allowlist_by_category.items())),
                "entries": [entry.to_json() for entry in self.allowlist],
            },
            "summary": self.summary(),
            "errors": list(self.errors),
        }


def _display_path(path: Path, root: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return str(path)


def run_preflight(
    root: Path,
    identity_path: Path | None = None,
    *,
    check_mode: bool = False,
    max_samples: int = 5,
    allowlist: tuple[AllowlistEntry, ...] = ALLOWLIST,
) -> PreflightResult:
    root = root.resolve()
    if identity_path is None:
        identity_path = root / DEFAULT_IDENTITY
    elif not identity_path.is_absolute():
        identity_path = root / identity_path
    identity_path = identity_path.resolve()
    result = PreflightResult(
        root=root,
        identity_path=identity_path,
        check_mode=check_mode,
        max_samples=max_samples,
        allowlist=allowlist,
    )

    base_check = CheckResult(id="base-identity", title="Base identity schema and values")
    result.checks.append(base_check)
    try:
        identity_display = _display_path(identity_path, root)
    except ValueError:
        identity_display = str(identity_path)
    values, errors = load_base_identity(identity_path)
    if errors:
        base_check.errors.extend(
            error.replace("base identity:", f"{identity_display}:", 1)
            for error in errors
        )
        result.skipped_due_to_identity_error = True
        return result
    assert values is not None
    expected_errors = expected_base_identity_errors(values)
    if expected_errors:
        base_check.errors.extend(
            error.replace("base identity:", f"{identity_display}:", 1)
            for error in expected_errors
        )
        result.skipped_due_to_identity_error = True
        return result
    result.identity = values
    base_check.details = {"path": identity_display, "values": values}

    check_specs = (
        (
            "tauri-fallback",
            "Static Tauri fallback matches product_name/bundle_id",
            lambda: check_tauri_fallback(root, values),
        ),
        (
            "white-label-base-constants",
            "white_label.rs BASE_* constants match base identity",
            lambda: check_white_label_constants(root, values),
        ),
        (
            "web-branding-derivation",
            "Web branding embeds base identity and matches its schema",
            lambda: check_web_branding(root, values, identity_path),
        ),
        (
            "mobile-resolver-derivation",
            "Mobile resolver base identity schema and iOS derivation contract",
            lambda: check_mobile_resolver(root, values, identity_path),
        ),
        (
            "ios-derived-sites",
            "iOS App Group, URL scheme and fallback values match base identity",
            lambda: check_ios_derived(root, values),
        ),
        (
            "android-derived-sites",
            "Android namespace, debug suffix, archive and update template match",
            lambda: check_android_derived(root, values),
        ),
        (
            "release-derived-sites",
            "Update manifest, staging and release artifact names match base identity",
            lambda: check_release_derived(root, values),
        ),
    )
    for check_id, title, runner in check_specs:
        errors, details = runner()
        result.checks.append(
            CheckResult(id=check_id, title=title, errors=errors, details=details)
        )

    result.scan = scan_repository(
        root, values, max_samples=max_samples, allowlist=allowlist
    )
    return result


def render_text(result: PreflightResult) -> str:
    lines: list[str] = []
    mode_label = "canonical CI gate" if result.check_mode else "informational"
    lines.append(f"Identifier single-source preflight (M2-05, {mode_label})")
    lines.append(f"Repository: {result.root}")
    lines.append(f"Base identity: {_display_path(result.identity_path, result.root)}")
    if result.identity is not None:
        lines.append(
            f"  product_name={result.identity['product_name']!r} "
            f"bundle_id={result.identity['bundle_id']!r} "
            f"application_id={result.identity['application_id']!r}"
        )
    lines.append("")
    lines.append("Checks:")
    for check in result.checks:
        status = "PASS" if check.ok else "FAIL"
        lines.append(f"  [{status}] {check.id} — {check.title}")
        for error in check.errors:
            lines.append(f"      {error}")
    if result.skipped_due_to_identity_error:
        lines.append(
            "  [SKIP] dependent checks and literal scan skipped after base identity errors"
        )
    lines.append("")

    if result.scan is not None:
        scan = result.scan
        lines.append("Hardcoded base identity literal scan:")
        lines.append(
            f"  scanned files: {scan.scanned_files} "
            f"(allowlisted files: {scan.allowlisted_files}, "
            f"binary skipped: {scan.binary_files_skipped})"
        )
        categories = ", ".join(
            f"{category}={count}"
            for category, count in sorted(scan.allowed_by_category.items())
        )
        lines.append(
            f"  allowed occurrences: {scan.allowed_occurrences}"
            + (f" ({categories})" if categories else "")
        )
        lines.append(
            f"  frozen wire/persisted occurrences (must NOT change): "
            f"{scan.frozen_occurrences}"
        )
        for sample in scan.frozen_samples:
            lines.append(
                f"      {sample.path}:{sample.line}: {sample.text} [{sample.label}]"
            )
        lines.append(
            f"  unexpected hardcoded occurrences: {scan.unexpected_occurrences}"
        )
        for sample in scan.unexpected_samples:
            lines.append(
                f"      {sample.path}:{sample.line}:{sample.column}: "
                f"{sample.text!r} [{sample.literal}: {sample.label}]"
            )
        for error in scan.errors:
            lines.append(f"  ERROR: {error}")
        lines.append("")

    summary = result.summary()
    lines.append("Summary:")
    lines.append(
        f"  checks: {summary['checks_total']} total, "
        f"{summary['checks_failed']} failed; errors: {summary['errors']}"
    )
    lines.append(
        f"  allowed occurrences: {summary['allowed_occurrences']}, "
        f"frozen wire: {summary['frozen_wire_occurrences']}, "
        f"unexpected: {summary['unexpected_occurrences']}"
    )
    lines.append(
        f"  mode: {summary['mode']} "
        + (
            "(canonical CI gate identity-single-source)"
            if result.check_mode
            else "(preflight/informational)"
        )
    )
    lines.append("")

    if result.errors:
        lines.append(
            f"FAIL: identifier single-source preflight has "
            f"{len(result.errors)} structural/scanner error(s)"
        )
    elif result.check_mode and result.unexpected_occurrences > 0:
        lines.append(
            f"FAIL: --check found {result.unexpected_occurrences} unexpected "
            "hardcoded base identity literal(s)"
        )
    else:
        mode = "--check " if result.check_mode else ""
        lines.append(
            f"OK: identifier single-source preflight passed ({mode}"
            f"{result.unexpected_occurrences} unexpected occurrence(s) reported)"
        )
        if result.unexpected_occurrences > 0:
            lines.append(
                "  informational mode: unexpected occurrences do not fail; "
                "use --check to enforce as a CI gate"
            )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument(
        "--identity",
        type=Path,
        default=None,
        help=f"base identity document (default: {DEFAULT_IDENTITY})",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help=(
            "preflight gate mode: structural drift, scanner errors and unexpected "
            "hardcoded base identity literals exit 1"
        ),
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="emit machine-readable JSON instead of the text report",
    )
    parser.add_argument(
        "--max-samples",
        type=int,
        default=5,
        help="maximum samples retained per category/literal list (default: 5)",
    )
    args = parser.parse_args(argv)
    if args.max_samples < 0:
        print("FAIL: --max-samples must be >= 0", file=sys.stderr)
        return 2

    result = run_preflight(
        args.root,
        args.identity,
        check_mode=args.check,
        max_samples=args.max_samples,
    )
    if args.json:
        print(json.dumps(result.to_json(), ensure_ascii=False, indent=2))
    else:
        print(render_text(result))
    for error in result.errors:
        if args.json:
            print(f"FAIL: {error}", file=sys.stderr)
    if not result.ok:
        if result.errors:
            print(
                f"FAIL: {len(result.errors)} error(s) in identifier single-source preflight",
                file=sys.stderr,
            )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
