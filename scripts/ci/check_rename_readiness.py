#!/usr/bin/env python3
"""M2 rename readiness preflight checker (PRD-1 0/1, PRD-rest appendix E).

The M2 rename gate (executed after 2026-12-27; docs/prd/M2-decision-record.md
D1-D6) replaces the legacy airhand identifiers described in
PRD-rest-categories.md appendix E with Rete names. This checker does not
perform the rename. It:

  * parses and validates every expected appendix E row,
  * scans the repository for each appendix E identifier category and reports
    occurrence counts plus sample file:line locations (including standalone
    lowercase ``airhand`` tokens used as data paths / URL schemes / cert SANs
    and the ``airhand-client`` package name). Script paths refer to the
    post-gate ``crates/rete-*`` workspace layout,
  * separates unallowlisted rename-target occurrences from explicitly
    allowlisted legacy occurrences accepted by the gate decisions:
      - D1 legacy app/bundle IDs (``app.airhand.*``,
        ``group.app.airhand.ios``), URL scheme ``airhand`` and data path
        ``airhand``,
      - D4 persisted OS identifiers (Windows service/registry/VDD, macOS
        helper/device names, FUSE/install paths, single-instance names) and
        frozen wire/persisted strings,
      - D6 legacy update asset/manifest compatibility names,
      - compatibility fallback code (legacy ``AIRHAND_*`` env aliases,
        ``airhand.*`` build/update settings, dual-accepted ``airhand-*``
        domains, legacy ``airhand.db`` and audit-path migrations),
      - historical docs/decision reports, localization zh-track files, test
        fixtures and checker scripts,
  * reads a bounded binary-detection prefix and streams text files line by
    line instead of loading whole files into memory,
  * skips VCS/cache/dependency directories and only path-specific generated or
    build output directories (a source directory named ``build`` or ``gen`` is
    still scanned),
  * classifies ALPN / Noise / pairing / maintained wire and persisted strings
    as frozen (must NOT change) instead of rename targets,
  * reports unresolved appendix E decision markers and recognizes explicit
    resolved decision markers (bundle/application ID scheme, server DB
    filename, audit path, internal identifier exposure, and build signing
    settings). An unresolved marker takes precedence; a row without unresolved
    markers is resolved and reports its explicit resolution marker when present.

Remaining unallowlisted occurrences are reported as progress and do not fail
``--check``; ``--fail-on-remaining`` fails when any unallowlisted rename-target
occurrence remains (legacy-allowed occurrences excluded). Missing/unparseable
appendix E rows and scanner errors always fail. ``--fail-on-unresolved`` fails
when an appendix E decision marker is unresolved.

Usage:
  python3 scripts/ci/check_rename_readiness.py [--root PATH] [--prd PATH]
      [--check] [--json] [--max-samples N]
      [--fail-on-remaining] [--fail-on-unresolved]
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Pattern

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_ROOT = SCRIPT_DIR.parents[1]
DEFAULT_PRD = Path("docs/prd/PRD-rest-categories.md")

APPENDIX_E_HEADING_RE = re.compile(r"^##\s*부록\s*E(?:\.|\s|$)")
NEXT_HEADING_RE = re.compile(r"^##\s+")
TABLE_SEPARATOR_RE = re.compile(r"^:?-{3,}:?$")
PAREN_SUFFIX_RE = re.compile(r"\s*\([^)]*\)\s*$")

# Always skipped regardless of location: VCS metadata, tool caches, dependency
# trees, and Rust build output.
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

# Build/generated output directories excluded only at these repo-relative
# paths. Bare names such as "build", "dist", "out", "gen", or "generated" are
# deliberately NOT global exclusions so future real source directories with
# those names are still scanned.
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

# Binary detection only needs a bounded prefix; text files are then streamed.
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

# ASCII identifier boundaries deliberately avoid Python's Unicode \b: Korean
# prose often attaches particles directly to identifiers (e.g. airhand를).
LB = r"(?<![A-Za-z0-9_])"
RB = r"(?![A-Za-z0-9_])"
TOKEN_LB = r"(?<![A-Za-z0-9_-])"
TOKEN_RB = r"(?![A-Za-z0-9_-])"


def _token_pattern(token: str) -> Pattern[str]:
    return re.compile(LB + re.escape(token) + RB)


@dataclass(frozen=True)
class PatternSpec:
    label: str
    regex: Pattern[str]


@dataclass(frozen=True)
class CategorySpec:
    id: str
    title: str
    appendix_rows: tuple[str, ...]
    disposition: str  # "rename" or "frozen"
    patterns: tuple[PatternSpec, ...]
    note: str = ""


FROZEN_WIRE_PATTERNS: tuple[PatternSpec, ...] = (
    PatternSpec("ALPN (signaling)", _token_pattern("airhand/1")),
    PatternSpec("ALPN (direct)", _token_pattern("airhand-direct/1")),
    PatternSpec("Noise prologue", _token_pattern("airhand e2e 9")),
    PatternSpec("pairing password prefix", _token_pattern("airhand pairing 9")),
    PatternSpec("PAKE controller identity", _token_pattern("airhand controller")),
    PatternSpec("PAKE host identity", _token_pattern("airhand host")),
    PatternSpec("session key label (control datagram)", _token_pattern("airhand control datagram")),
    PatternSpec("session key label (control)", _token_pattern("airhand control")),
    PatternSpec("session key label (video)", _token_pattern("airhand video")),
    PatternSpec("session key label (bulk)", _token_pattern("airhand bulk")),
    PatternSpec("session key label (files)", _token_pattern("airhand files")),
    PatternSpec("session key label (audio)", _token_pattern("airhand audio")),
    PatternSpec("safety-code derivation", _token_pattern("airhand safety code")),
    # Persisted Windows DPAPI entropy is also compatibility-frozen: changing it
    # makes existing config.toml secrets unreadable after update.
    PatternSpec(
        "persisted DPAPI entropy (control code)",
        _token_pattern("airhand control code secret v1"),
    ),
    PatternSpec(
        "persisted DPAPI entropy (saved device code)",
        _token_pattern("airhand saved device code v1"),
    ),
    PatternSpec(
        "persisted DPAPI entropy (host identity)",
        _token_pattern("airhand host identity v1"),
    ),
    PatternSpec(
        "persisted DPAPI entropy (pairing code)",
        _token_pattern("airhand pairing code v1"),
    ),
    PatternSpec(
        "persisted DPAPI entropy (console identity)",
        _token_pattern("airhand console identity v1"),
    ),
)


def _rename_patterns() -> dict[str, tuple[PatternSpec, ...]]:
    return {
        "product_name_ui": (
            PatternSpec("standalone product name / UI string", re.compile(LB + r"Airhand" + RB)),
        ),
        "app_ids": (
            PatternSpec(
                "app.airhand.* bundle/application identifier",
                re.compile(r"(?<![A-Za-z0-9_-])app\.airhand(?:\.[A-Za-z0-9_{}-]+)*(?![A-Za-z0-9_-])"),
            ),
            PatternSpec(
                "bare airhand.ios identifier",
                re.compile(r"(?<![A-Za-z0-9_.-])airhand\.ios(?![A-Za-z0-9_-])"),
            ),
        ),
        "rust_packages": (
            PatternSpec(
                "airhand-* Rust package",
                re.compile(
                    TOKEN_LB
                    + r"airhand-(?:proto|link|server|web|mobile|android|ios|module|audit|"
                    r"approval|entitlement(?:-tool)?)"
                    + TOKEN_RB
                ),
            ),
            PatternSpec(
                "airhand_* / libairhand_* Rust library",
                re.compile(
                    LB
                    + r"(?:airhand_(?:lib|proto|link|server|web|mobile|module|android|ios|"
                    r"audit|approval|entitlement)|libairhand_(?:android|ios))"
                    + RB
                ),
            ),
            PatternSpec(
                "airhand-client client npm package name",
                re.compile(TOKEN_LB + r"airhand-client" + TOKEN_RB),
            ),
            PatternSpec(
                "Cargo package name airhand",
                re.compile(r"\b(?:name|default-run)\s*=\s*\"airhand\""),
            ),
            PatternSpec(
                "Rust crate path airhand::",
                re.compile(LB + r"airhand::"),
            ),
            PatternSpec(
                "Rust use airhand",
                re.compile(LB + r"(?:use\s+airhand|(?:cargo|test)[^\n]*?\s-p\s+airhand)" + RB),
            ),
        ),
        "server_db": (
            PatternSpec("server database filename", _token_pattern("airhand.db")),
        ),
        "env_vars": (
            PatternSpec(
                "AIRHAND_* environment variable",
                re.compile(LB + r"AIRHAND_[A-Z0-9_]+" + RB),
            ),
        ),
        "signing_domains": (
            PatternSpec(
                "explicit signing/derived domain",
                re.compile(
                    TOKEN_LB
                    + r"airhand-(?:"
                    r"approval(?:-poll|-register)?-v[0-9]+|"
                    r"admin-cert-v[0-9]+|revocation-v[0-9]+|policy-v[0-9]+|"
                    r"entitlement-v[0-9]+|register-v[0-9]+|update-v[0-9]+|"
                    r"group|fixture-[A-Za-z0-9_-]+)"
                    + TOKEN_RB
                ),
            ),
            PatternSpec(
                "generic airhand-*-vN derived domain",
                re.compile(TOKEN_LB + r"airhand-[a-z0-9]+(?:-[a-z0-9]+)*-v[0-9]+" + TOKEN_RB),
            ),
            PatternSpec(
                "server space-separated derived domain",
                re.compile(
                    LB
                    + r"airhand (?:resume proof|resume token|code secret|code binding) v[0-9]+"
                    + RB
                ),
            ),
        ),
        "audit_paths": (
            PatternSpec(
                "audit path containing airhand",
                re.compile(r"airhand[\\/]+audit\.log"),
            ),
            PatternSpec(
                "audit path join(\"airhand\").join(\"audit.log\")",
                re.compile(r'join\("airhand"\)\s*\.\s*join\("audit\.log"\)'),
            ),
        ),
        "internal_identifiers": (
            PatternSpec(
                "internal airhand.* key/namespace",
                re.compile(
                    r"airhand\.(?:single-instance(?:\.[A-Za-z0-9_{}-]+)?|appearance|enhance|"
                    r"localCursor|softwareCursor|playRemoteSound|scrollStyle|toolbarEdge|route|"
                    r"termFontSize|theme|remoteAppearance)"
                    + RB
                ),
            ),
            PatternSpec(
                "injected __AIRHAND_*__ global",
                re.compile(r"__AIRHAND_[A-Z0-9_]+__"),
            ),
            PatternSpec(
                "internal airhand-* identifier",
                re.compile(LB + r"airhand-[A-Za-z0-9_-]+"),
            ),
            PatternSpec(
                "internal airhand_* identifier",
                re.compile(LB + r"airhand_[a-z][a-z0-9_]*"),
            ),
            # Standalone lowercase token: iOS URL scheme, server cert SAN,
            # client build-identity data_path, logger tag, OS data dir, etc.
            # Dot/hyphen/underscore neighbors keep this from double-counting
            # airhand-*, airhand_*, app.airhand*, airhand.db, and airhand.*;
            # remaining overlaps (airhand/1, airhand::) are resolved by
            # category priority in scan_line().
            PatternSpec(
                "standalone lowercase airhand token (data path / URL scheme / cert SAN)",
                re.compile(r"(?<![A-Za-z0-9_.-])airhand(?![A-Za-z0-9_.-])"),
            ),
        ),
        "update_settings": (
            PatternSpec(
                "AIRHAND_UPDATE_* settings",
                re.compile(LB + r"AIRHAND_UPDATE_[A-Z0-9_]+" + RB),
            ),
            PatternSpec(
                "Gradle update setting",
                re.compile(r"airhand\.(?:updateRepo|updatePublicKey|repo)" + RB),
            ),
            PatternSpec(
                "Airhand_* update asset name",
                re.compile(LB + r"Airhand_[A-Za-z0-9._${}-]+"),
            ),
            PatternSpec(
                "airhand-server/web_* update asset name",
                re.compile(LB + r"airhand-(?:server|web)_[A-Za-z0-9._${}-]+"),
            ),
        ),
        "build_signing": (
            PatternSpec(
                "Gradle build signing setting",
                re.compile(
                    r"airhand\.(?:keystore|keyAlias|keyPassword|keystorePassword|server|serverFp)"
                    + RB
                ),
            ),
        ),
    }


RENAME_PATTERNS = _rename_patterns()


CATEGORY_SPECS: tuple[CategorySpec, ...] = (
    CategorySpec(
        id="product_name_ui",
        title="Product name / UI strings",
        appendix_rows=("제품명", "UI·로케일 문자열"),
        disposition="rename",
        patterns=RENAME_PATTERNS["product_name_ui"],
    ),
    CategorySpec(
        id="app_ids",
        title="App / bundle identifiers",
        appendix_rows=("앱 식별자",),
        disposition="rename",
        patterns=RENAME_PATTERNS["app_ids"],
    ),
    CategorySpec(
        id="rust_packages",
        title="Rust packages / libraries",
        appendix_rows=("Rust 패키지·라이브러리",),
        disposition="rename",
        patterns=RENAME_PATTERNS["rust_packages"],
    ),
    CategorySpec(
        id="server_db",
        title="Server DB filename",
        appendix_rows=("서버 DB 파일",),
        disposition="rename",
        patterns=RENAME_PATTERNS["server_db"],
    ),
    CategorySpec(
        id="env_vars",
        title="AIRHAND_* environment variables (other than update settings)",
        appendix_rows=("환경 변수",),
        disposition="rename",
        patterns=RENAME_PATTERNS["env_vars"],
    ),
    CategorySpec(
        id="signing_domains",
        title="Signing / derived domain strings",
        appendix_rows=("서명·파생 도메인 문자열",),
        disposition="rename",
        patterns=RENAME_PATTERNS["signing_domains"],
    ),
    CategorySpec(
        id="frozen_wire",
        title="Frozen wire / persisted compatibility strings (must NOT change)",
        appendix_rows=("프로토콜 ALPN", "Noise prologue·페어링 문자열"),
        disposition="frozen",
        patterns=FROZEN_WIRE_PATTERNS,
        note=(
            "Do not include these in the rename replacement. ALPN, Noise/prologue, "
            "PAKE, key-derivation labels, and persisted DPAPI entropy are compatibility "
            "strings; old and new peers/saved data must keep working."
        ),
    ),
    CategorySpec(
        id="audit_paths",
        title="Audit log paths",
        appendix_rows=("감사 로그 경로",),
        disposition="rename",
        patterns=RENAME_PATTERNS["audit_paths"],
    ),
    CategorySpec(
        id="internal_identifiers",
        title="Internal identifiers",
        appendix_rows=("내부 식별자",),
        disposition="rename",
        patterns=RENAME_PATTERNS["internal_identifiers"],
        note=(
            "Also covers standalone lowercase airhand tokens used as data paths "
            "or OS identifiers (iOS URL scheme, certificate SAN, build-identity "
            "data_path, logger tags). More specific airhand-*, airhand_*, "
            "app.airhand*, and airhand.db matches keep their own categories."
        ),
    ),
    CategorySpec(
        id="update_settings",
        title="Update settings / asset names",
        appendix_rows=("업데이트 설정·자산명",),
        disposition="rename",
        patterns=RENAME_PATTERNS["update_settings"],
    ),
    CategorySpec(
        id="build_signing",
        title="Build signing settings",
        appendix_rows=("빌드 서명 설정",),
        disposition="rename",
        patterns=RENAME_PATTERNS["build_signing"],
    ),
)

CATEGORY_BY_ID = {spec.id: spec for spec in CATEGORY_SPECS}

# Resolution priority: specific / frozen claims first; generic internal last.
CATEGORY_PRIORITY = {
    "frozen_wire": 0,
    "server_db": 1,
    "app_ids": 2,
    "update_settings": 3,
    "build_signing": 4,
    "signing_domains": 5,
    "audit_paths": 6,
    "rust_packages": 7,
    "env_vars": 8,
    "product_name_ui": 9,
    "internal_identifiers": 10,
}

ROW_TO_CATEGORY = {
    row: spec.id
    for spec in CATEGORY_SPECS
    for row in spec.appendix_rows
}
FROZEN_ROW_TARGETS = frozenset(
    row
    for spec in CATEGORY_SPECS
    if spec.disposition == "frozen"
    for row in spec.appendix_rows
)


# ---------------------------------------------------------------------------
# Explicit legacy allowlist for accepted rename-gate exceptions
# ---------------------------------------------------------------------------
# The executed rename gate keeps the D1/D4 legacy values below, and one-major
# compatibility fallbacks remain in code. Each entry is path/category/line
# scoped so an unallowlisted legacy identifier still counts as a remaining
# rename target and fails --fail-on-remaining.


@dataclass(frozen=True)
class LegacyAllowlistEntry:
    """One explicit accepted-legacy rule with a reporting category and reason."""

    id: str
    category: str
    reason: str
    paths: tuple[str, ...] = ()
    scanner_categories: tuple[str, ...] = ()
    text_regex: Pattern[str] | None = None
    line_regex: Pattern[str] | None = None

    def matches(
        self, rel_path: str, line: str, scanner_category: str, text: str
    ) -> bool:
        if self.paths and not any(
            fnmatch.fnmatchcase(rel_path, pattern) for pattern in self.paths
        ):
            return False
        if self.scanner_categories and scanner_category not in self.scanner_categories:
            return False
        if self.text_regex is not None and not self.text_regex.search(text):
            return False
        if self.line_regex is not None and not self.line_regex.search(line):
            return False
        return True


_D4_PERSISTED_OS_PATHS = (
    "client/src-tauri/src/winsvc/*",
    "client/src-tauri/src/single_instance.rs",
    "client/src-tauri/src/clipfiles/*",
    "client/src-tauri/src/awdl/*",
    "client/src-tauri/src/host/mic/*",
    "client/src-tauri/src/host/camera.rs",
    "client/src-tauri/src/host/virtual_display/*",
    "client/src-tauri/src/host/audio/*",
    "client/src-tauri/src/login_item.rs",
    "client/src-tauri/src/uninstall.rs",
    "client/src-tauri/src/update/install.rs",
    "client/src-tauri/windows/*",
    "client/src-tauri/linux/*",
)

_LEGACY_DOC_PATHS = ("docs/*", "*.md")
_LEGACY_FIXTURE_PATHS = (
    "*/tests/*",
    "*/test/*",
    "*/fixtures/*",
    "*/tests.rs",
    "scripts/ci/test_*.py",
    "scripts/ci/check_rename_readiness.py",
    "scripts/ci/check_identity_single_source.py",
    "*.test.*",
    "*Test.kt",
    "*Tests.swift",
)

LEGACY_ALLOWLIST: tuple[LegacyAllowlistEntry, ...] = (
    LegacyAllowlistEntry(
        id="d1-legacy-app-ids",
        category="d1-legacy-app-id",
        reason="D1 keeps app.airhand.* / group.app.airhand.ios through M2",
        scanner_categories=("app_ids",),
        text_regex=re.compile(r"(?:^|\.)app\.airhand(?:\.|$)|^airhand\.ios$"),
    ),
    LegacyAllowlistEntry(
        id="d1-standalone-data-path",
        category="d1-data-path-url-scheme",
        reason="D1 keeps data_path airhand and URL scheme airhand through M2",
        scanner_categories=("internal_identifiers",),
        text_regex=re.compile(r"^airhand$"),
    ),
    LegacyAllowlistEntry(
        id="compat-env-aliases",
        category="compat-fallback-code",
        reason="One-major legacy AIRHAND_* env var aliases remain readable",
        scanner_categories=("env_vars",),
    ),
    LegacyAllowlistEntry(
        id="compat-update-settings",
        category="compat-fallback-code",
        reason="D5/D6 legacy airhand.* update settings and Airhand_* asset aliases remain",
        scanner_categories=("update_settings",),
    ),
    LegacyAllowlistEntry(
        id="compat-build-signing",
        category="compat-fallback-code",
        reason="D5 rete.* primary with airhand.*/AIRHAND_* one-major fallback",
        scanner_categories=("build_signing",),
    ),
    LegacyAllowlistEntry(
        id="compat-domain-dual-accept",
        category="compat-fallback-code",
        reason="D4 derived/signing domains keep one-major airhand-* dual acceptance",
        scanner_categories=("signing_domains",),
    ),
    LegacyAllowlistEntry(
        id="legacy-db-migration",
        category="legacy-migration",
        reason="D2 migrates legacy airhand.db once and keeps legacy filename references",
        scanner_categories=("server_db",),
    ),
    LegacyAllowlistEntry(
        id="legacy-audit-migration",
        category="legacy-migration",
        reason="D3 migrates legacy airhand audit paths once",
        scanner_categories=("audit_paths",),
    ),
    LegacyAllowlistEntry(
        id="compat-db-migrate-code",
        category="legacy-migration",
        reason="D2 migration compatibility code names legacy airhand.db/aliases",
        paths=("server/src/db_migrate.rs", "server/src/main.rs", "server/src/codes.rs"),
    ),
    LegacyAllowlistEntry(
        id="compat-audit-migrate-code",
        category="legacy-migration",
        reason="D3 migration compatibility code names legacy airhand audit directories",
        paths=("crates/rete-audit/src/*",),
    ),
    LegacyAllowlistEntry(
        id="d6-legacy-asset-names",
        category="d6-legacy-compat",
        reason="D6 publishes legacy Airhand asset/manifest compatibility names for one major",
        line_regex=re.compile(
            r"(?:Airhand_(?:\$\{|\{version\}|[0-9]|update|old)|"
            r"Airhand-update\.json|\.Airhand-(?:update|old)-|Airhand-old-|"
            r"Airhand-server_|Airhand-web_)"
        ),
    ),
    LegacyAllowlistEntry(
        id="d4-persisted-os-identifiers",
        category="d4-persisted-os",
        reason="D4 keeps persisted Windows/macOS/Linux service, registry, VDD, helper, device, FUSE and install identifiers legacy",
        paths=_D4_PERSISTED_OS_PATHS,
    ),
    LegacyAllowlistEntry(
        id="d1-mobile-shared-data-paths",
        category="d1-legacy-data-path",
        reason="D1 keeps data_path/URL scheme, iOS shared directories and base-identity consumer compatibility names legacy",
        paths=(
            "ios/Shared/SharedStore.swift",
            "ios/Airhand/Controller/ClipFiles.swift",
            "ios/project.yml",
            "ios/scripts/*",
            "android/app/src/main/java/app/airhand/android/core/ClipFiles.kt",
            "scripts/mobile/*",
            "crates/rete-module/src/entitlement/white_label.rs",
            "crates/rete-link/src/*",
            "crates/rete-mobile/src/*",
            "client/build-identity.json",
            "client/scripts/*",
            "client/src-tauri/src/lib.rs",
            "client/src-tauri/src/tray.rs",
            "client/src-tauri/src/config.rs",
        ),
    ),
    LegacyAllowlistEntry(
        id="historical-docs",
        category="historical-doc",
        reason="Historical PRDs, decision records and migration docs keep legacy identifiers",
        paths=_LEGACY_DOC_PATHS,
    ),
    LegacyAllowlistEntry(
        id="fixtures-and-checkers",
        category="test-fixture",
        reason="Tests, fixtures and checker scripts intentionally assert legacy values",
        paths=_LEGACY_FIXTURE_PATHS,
    ),
    LegacyAllowlistEntry(
        id="zh-locale-track",
        category="historical-doc",
        reason="P13 defers zh locale resource rename to parallel #39 track",
        paths=(
            "android/app/src/main/res/values-zh/*",
            "client/src/locales/zh.ts",
        ),
    ),
    LegacyAllowlistEntry(
        id="zh-string-guard-lines",
        category="historical-doc",
        reason="P13/#39 string-guard baseline freezes existing Han lines (comments/translations); they keep legacy identifiers until the zh track",
        line_regex=re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]"),
    ),
    LegacyAllowlistEntry(
        id="d6-legacy-update-clients-and-docs",
        category="d6-legacy-compat",
        reason="D6 keeps legacy Airhand asset/manifest fallback names and update-client compatibility helpers for one major",
        paths=(
            ".github/scripts/sign-update.mjs",
            ".github/workflows/release.yml",
            "android/app/src/main/java/app/airhand/android/core/Update.kt",
            "ios/Airhand/Core/Updater.swift",
            "ios/.gitignore",
            "client/src-tauri/src/update/mod.rs",
            "client/src-tauri/src/config/build_info.rs",
        ),
    ),
    LegacyAllowlistEntry(
        id="d4-persisted-device-names",
        category="d4-persisted-os",
        reason="D4 keeps persisted virtual device names and base virtual-display identifier legacy",
        line_regex=re.compile(
            r"Airhand (?:Microphone|Camera|Screen)|airhand-virtual-display"
        ),
    ),
    LegacyAllowlistEntry(
        id="external-airhand-dock-dependency",
        category="compat-fallback-code",
        reason="Upstream git dependency crate is named airhand-dock; not a Rete package rename target",
        text_regex=re.compile(r"airhand[-_]dock"),
        scanner_categories=("internal_identifiers",),
    ),
    LegacyAllowlistEntry(
        id="deployment-legacy-service-names",
        category="compat-fallback-code",
        reason="Existing Docker image/service/container names airhand-server/airhand-web stay for deployment compatibility",
        paths=(
            "docker-compose.yml",
            "web/docker-compose.yml",
            ".github/workflows/release.yml",
        ),
        text_regex=re.compile(r"airhand-(?:server|web)"),
        scanner_categories=("rust_packages",),
    ),
    LegacyAllowlistEntry(
        id="seed-manifest-legacy-path-map",
        category="legacy-migration",
        reason="Seed manifest generator maps legacy PRD/INVENTORY crate path tokens to renamed directories",
        paths=("crates/rete-module/scripts/generate_seed_manifests.py",),
        line_regex=re.compile(r'"crates/airhand-'),
        scanner_categories=("rust_packages",),
    ),
    LegacyAllowlistEntry(
        id="browser-persisted-storage-keys",
        category="compat-fallback-code",
        reason="Browser localStorage/IndexedDB keys persist user settings across the rename; legacy names remain readable",
        paths=(
            "client/src/lib/store.ts",
            "client/src/lib/terminal.ts",
            "client/src/lib/theme.ts",
            "client/src/lib/wallpaper.ts",
        ),
        text_regex=re.compile(r"^airhand\.[a-zA-Z]"),
        scanner_categories=("internal_identifiers",),
    ),
    LegacyAllowlistEntry(
        id="web-auth-legacy-cookie",
        category="compat-fallback-code",
        reason="Web console accepts legacy airhand_auth/airhand-web-session tokens for one major",
        paths=("web/src/auth.rs",),
        text_regex=re.compile(r"^(?:airhand_auth|airhand-web-session)$"),
        scanner_categories=("internal_identifiers",),
    ),
    LegacyAllowlistEntry(
        id="web-service-identifier-test-assertions",
        category="d4-persisted-os",
        reason="Web base identity tests assert D4 persisted service_identifier legacy value",
        paths=("web/src/branding.rs", "web/src/console.rs"),
        line_regex=re.compile(r"service_identifier|serviceIdentifier"),
        scanner_categories=("product_name_ui",),
    ),
)
LEGACY_ALLOWLIST_BY_ID = {entry.id: entry for entry in LEGACY_ALLOWLIST}


@dataclass(frozen=True)
class DecisionSpec:
    id: str
    row: str
    description: str


DECISION_SPECS: tuple[DecisionSpec, ...] = (
    DecisionSpec("app-id-scheme", "앱 식별자", "bundle / application ID scheme"),
    DecisionSpec("server-db-filename", "서버 DB 파일", "server DB filename"),
    DecisionSpec("audit-path", "감사 로그 경로", "audit log path"),
    DecisionSpec(
        "internal-identifier-exposure",
        "내부 식별자",
        "internal identifier wire exposure",
    ),
    DecisionSpec("build-signing-settings", "빌드 서명 설정", "build signing settings"),
)


def normalize_row_target(raw: str) -> str:
    text = raw.strip().replace("`", "")
    text = PAREN_SUFFIX_RE.sub("", text)
    return re.sub(r"\s+", " ", text).strip()


@dataclass(frozen=True)
class AppendixRow:
    target: str
    normalized_target: str
    current: str
    after: str
    method: str
    line: int
    category: str


@dataclass
class AppendixParseResult:
    path: Path
    rows: list[AppendixRow] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if not (stripped.startswith("|") and stripped.endswith("|")):
        return []
    return [cell.strip() for cell in stripped[1:-1].split("|")]


def parse_appendix_e(path: Path) -> AppendixParseResult:
    result = AppendixParseResult(path=path)
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        result.errors.append(f"cannot read appendix E document {path}: {exc}")
        return result

    lines = text.splitlines()
    start = None
    for index, line in enumerate(lines):
        if APPENDIX_E_HEADING_RE.match(line):
            start = index + 1
            break
    if start is None:
        result.errors.append(f"appendix E heading not found in {path}")
        return result

    end = len(lines)
    for index in range(start, len(lines)):
        if NEXT_HEADING_RE.match(lines[index]):
            end = index
            break

    table_start = None
    for index in range(start, end):
        if lines[index].lstrip().startswith("|"):
            table_start = index
            break
    if table_start is None:
        result.errors.append(f"appendix E table not found in {path}:{start}")
        return result

    header = _split_table_row(lines[table_start])
    if (
        len(header) != 4
        or normalize_row_target(header[0]) != "대상"
        or not header[1].startswith("현재 식별자")
        or normalize_row_target(header[2]) != "개명 후 값"
        or normalize_row_target(header[3]) != "교체 방식"
    ):
        result.errors.append(
            f"{path}:{table_start + 1}: malformed appendix E table header: "
            f"expected 4 columns [대상, 현재 식별자 ..., 개명 후 값, 교체 방식], got {header}"
        )
        return result

    separator_index = table_start + 1
    separator = _split_table_row(lines[separator_index]) if separator_index < end else []
    if len(separator) != 4 or not all(TABLE_SEPARATOR_RE.match(cell) for cell in separator):
        result.errors.append(
            f"{path}:{separator_index + 1}: malformed appendix E table separator"
        )
        return result

    seen: set[str] = set()
    for index in range(separator_index + 1, end):
        raw_line = lines[index]
        if not raw_line.lstrip().startswith("|"):
            break
        cells = _split_table_row(raw_line)
        if len(cells) != 4 or any(cell == "" for cell in cells):
            result.errors.append(
                f"{path}:{index + 1}: malformed appendix E row: expected 4 non-empty cells, got {len(cells)}"
            )
            continue
        target = normalize_row_target(cells[0])
        category = ROW_TO_CATEGORY.get(target)
        if category is None:
            result.errors.append(
                f"{path}:{index + 1}: unmapped appendix E row: {target!r}"
            )
            continue
        if target in seen:
            result.errors.append(
                f"{path}:{index + 1}: duplicate appendix E row: {target!r}"
            )
            continue
        seen.add(target)
        if target in FROZEN_ROW_TARGETS:
            freeze_marker = f"{cells[2]} {cells[3]}"
            if "동결" not in freeze_marker:
                result.errors.append(
                    f"{path}:{index + 1}: frozen appendix E row {target!r} lacks 동결 marker"
                )
        result.rows.append(
            AppendixRow(
                target=target,
                normalized_target=target,
                current=cells[1],
                after=cells[2],
                method=cells[3],
                line=index + 1,
                category=category,
            )
        )

    if not result.rows and not result.errors:
        result.errors.append(f"appendix E table has no data rows in {path}")

    for expected in ROW_TO_CATEGORY:
        if expected not in seen:
            result.errors.append(f"missing appendix E row: {expected}")
    return result


@dataclass
class MatchSample:
    path: str
    line: int
    column: int
    text: str
    label: str

    def to_json(self) -> dict:
        return {
            "path": self.path,
            "line": self.line,
            "column": self.column,
            "text": self.text,
            "label": self.label,
        }


@dataclass
class CategoryResult:
    spec: CategorySpec
    count: int = 0
    remaining_count: int = 0
    legacy_allowed_count: int = 0
    files: set[str] = field(default_factory=set)
    remaining_files: set[str] = field(default_factory=set)
    legacy_files: set[str] = field(default_factory=set)
    legacy_by_entry: dict[str, int] = field(default_factory=dict)
    samples: list[MatchSample] = field(default_factory=list)
    remaining_samples: list[MatchSample] = field(default_factory=list)
    legacy_samples: list[MatchSample] = field(default_factory=list)

    def to_json(self) -> dict:
        return {
            "title": self.spec.title,
            "disposition": self.spec.disposition,
            "frozen": self.spec.disposition == "frozen",
            "must_not_change": self.spec.disposition == "frozen",
            "appendix_rows": list(self.spec.appendix_rows),
            "note": self.spec.note,
            "count": self.count,
            "remaining_count": self.remaining_count,
            "legacy_allowed_count": self.legacy_allowed_count,
            "file_count": len(self.files),
            "remaining_file_count": len(self.remaining_files),
            "legacy_allowed_file_count": len(self.legacy_files),
            "legacy_allowlist_hits": dict(sorted(self.legacy_by_entry.items())),
            "samples": [sample.to_json() for sample in self.samples],
            "remaining_samples": [
                sample.to_json() for sample in self.remaining_samples
            ],
            "legacy_allowed_samples": [
                sample.to_json() for sample in self.legacy_samples
            ],
        }


@dataclass(frozen=True)
class _Candidate:
    category: str
    start: int
    end: int
    text: str
    label: str


def _overlaps(a: _Candidate, b: _Candidate) -> bool:
    return a.start < b.end and b.start < a.end


def scan_line(line: str) -> list[_Candidate]:
    candidates: list[_Candidate] = []
    for spec in CATEGORY_SPECS:
        for pattern in spec.patterns:
            for match in pattern.regex.finditer(line):
                if match.end() > match.start():
                    candidates.append(
                        _Candidate(
                            category=spec.id,
                            start=match.start(),
                            end=match.end(),
                            text=match.group(0),
                            label=pattern.label,
                        )
                    )
    candidates.sort(
        key=lambda c: (
            CATEGORY_PRIORITY[c.category],
            -(c.end - c.start),
            c.start,
            c.end,
        )
    )
    selected: list[_Candidate] = []
    for candidate in candidates:
        if any(_overlaps(candidate, kept) for kept in selected):
            continue
        selected.append(candidate)
    selected.sort(key=lambda c: (c.start, c.end))
    return selected


def _is_binary_suffix(path: Path) -> bool:
    return path.suffix.lower() in BINARY_SUFFIXES


def _is_excluded_dir(rel_dir: str, name: str) -> bool:
    if name in EXCLUDED_DIR_NAMES:
        return True
    rel_child = f"{rel_dir}/{name}" if rel_dir else name
    return rel_child in EXCLUDED_RELATIVE_DIRS


def _legacy_allowlist_entry(
    rel: str,
    line: str,
    candidate: _Candidate,
    allowlist: tuple[LegacyAllowlistEntry, ...],
) -> LegacyAllowlistEntry | None:
    for entry in allowlist:
        if entry.matches(rel, line, candidate.category, candidate.text):
            return entry
    return None


def scan_repository(
    root: Path,
    *,
    max_samples: int,
    allowlist: tuple[LegacyAllowlistEntry, ...] = LEGACY_ALLOWLIST,
) -> tuple[dict[str, CategoryResult], int, int, list[str]]:
    results = {spec.id: CategoryResult(spec=spec) for spec in CATEGORY_SPECS}
    errors: list[str] = []
    scanned_files = 0
    binary_skipped = 0

    if not root.exists():
        return results, 0, 0, [f"repository root does not exist: {root}"]
    if not root.is_dir():
        return results, 0, 0, [f"repository root is not a directory: {root}"]

    def on_walk_error(exc: OSError) -> None:
        errors.append(f"walk error under {root}: {exc}")

    for dirpath, dirnames, filenames in os.walk(root, onerror=on_walk_error, followlinks=False):
        rel_dir_path = Path(dirpath).relative_to(root).as_posix()
        rel_dir = "" if rel_dir_path == "." else rel_dir_path
        dirnames[:] = sorted(
            name
            for name in dirnames
            if not _is_excluded_dir(rel_dir, name)
        )
        for filename in sorted(filenames):
            path = Path(dirpath) / filename
            if path.is_symlink():
                continue
            if _is_binary_suffix(path):
                binary_skipped += 1
                continue
            try:
                with path.open("rb") as probe:
                    prefix = probe.read(BINARY_PROBE_BYTES)
            except OSError as exc:
                errors.append(f"cannot read {path}: {exc}")
                continue
            if b"\x00" in prefix:
                binary_skipped += 1
                continue
            rel = path.relative_to(root).as_posix()
            try:
                with path.open("r", encoding="utf-8", errors="replace") as text_stream:
                    scanned_files += 1
                    lineno = 0
                    for physical_line in text_stream:
                        # Match Path.read_text().splitlines() semantics while
                        # streaming, so line numbers stay accurate.
                        for line in physical_line.splitlines() or [""]:
                            lineno += 1
                            for candidate in scan_line(line):
                                bucket = results[candidate.category]
                                bucket.count += 1
                                bucket.files.add(rel)
                                sample = MatchSample(
                                    path=rel,
                                    line=lineno,
                                    column=candidate.start + 1,
                                    text=candidate.text,
                                    label=candidate.label,
                                )
                                if len(bucket.samples) < max_samples:
                                    bucket.samples.append(sample)
                                if bucket.spec.disposition == "frozen":
                                    # Frozen strings are their own bucket and are
                                    # not legacy-allowed rename targets.
                                    continue
                                allow_entry = _legacy_allowlist_entry(
                                    rel, line, candidate, allowlist
                                )
                                if allow_entry is not None:
                                    bucket.legacy_allowed_count += 1
                                    bucket.legacy_files.add(rel)
                                    bucket.legacy_by_entry[allow_entry.id] = (
                                        bucket.legacy_by_entry.get(allow_entry.id, 0) + 1
                                    )
                                    if len(bucket.legacy_samples) < max_samples:
                                        bucket.legacy_samples.append(sample)
                                else:
                                    bucket.remaining_count += 1
                                    bucket.remaining_files.add(rel)
                                    if len(bucket.remaining_samples) < max_samples:
                                        bucket.remaining_samples.append(sample)
            except OSError as exc:
                errors.append(f"cannot read {path}: {exc}")
    return results, scanned_files, binary_skipped, errors


@dataclass(frozen=True)
class DecisionStatus:
    spec: DecisionSpec
    line: int | None
    status: str  # "unresolved" or "resolved"
    marker: str | None
    resolution_marker: str | None
    row_text: str | None

    def to_json(self) -> dict:
        return {
            "id": self.spec.id,
            "description": self.spec.description,
            "row": self.spec.row,
            "status": self.status,
            "marker": self.marker,
            "resolution_marker": self.resolution_marker,
            "line": self.line,
            "text": self.row_text,
        }


UNRESOLVED_MARKERS = ("미결", "확인 필요", "확정 필요")
RESOLVED_MARKERS = (
    "M2-decision-record.md",
    "결정 완료",
    "결정:",
    "결정 A",
    "결정 C",
    "수락됨",
)


def _unresolved_marker(row: AppendixRow) -> str | None:
    text = " ".join((row.current, row.after, row.method))
    for marker in UNRESOLVED_MARKERS:
        if marker in text:
            return marker
    if row.normalized_target == "내부 식별자" and "노출 여부" in text:
        return "노출 여부 확인"
    return None


def _resolved_marker(row: AppendixRow) -> str | None:
    text = " ".join((row.current, row.after, row.method))
    for marker in RESOLVED_MARKERS:
        if marker in text:
            return marker
    return None


def detect_decisions(rows: list[AppendixRow]) -> list[DecisionStatus]:
    by_target = {row.normalized_target: row for row in rows}
    statuses: list[DecisionStatus] = []
    for spec in DECISION_SPECS:
        row = by_target.get(spec.row)
        if row is None:
            statuses.append(
                DecisionStatus(
                    spec=spec,
                    line=None,
                    status="unresolved",
                    marker="row missing",
                    resolution_marker=None,
                    row_text=None,
                )
            )
            continue
        marker = _unresolved_marker(row)
        resolution_marker = None if marker else _resolved_marker(row)
        statuses.append(
            DecisionStatus(
                spec=spec,
                line=row.line,
                status="unresolved" if marker else "resolved",
                marker=marker,
                resolution_marker=resolution_marker,
                row_text=" | ".join((row.target, row.current, row.after, row.method)),
            )
        )
    return statuses


@dataclass
class PreflightResult:
    root: Path
    prd_path: Path
    check_mode: bool
    appendix_rows: list[AppendixRow] = field(default_factory=list)
    categories: dict[str, CategoryResult] = field(default_factory=dict)
    decisions: list[DecisionStatus] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    scanned_files: int = 0
    binary_skipped: int = 0

    @property
    def ok(self) -> bool:
        return not self.errors

    def summary(self) -> dict:
        rename = [c for c in self.categories.values() if c.spec.disposition == "rename"]
        frozen = [c for c in self.categories.values() if c.spec.disposition == "frozen"]
        remaining_files: set[str] = set()
        legacy_files: set[str] = set()
        frozen_files: set[str] = set()
        legacy_by_entry: dict[str, int] = {}
        for category in rename:
            remaining_files.update(category.remaining_files)
            legacy_files.update(category.legacy_files)
            for entry_id, count in category.legacy_by_entry.items():
                legacy_by_entry[entry_id] = legacy_by_entry.get(entry_id, 0) + count
        legacy_by_category: dict[str, int] = {}
        for entry_id, count in legacy_by_entry.items():
            entry = LEGACY_ALLOWLIST_BY_ID.get(entry_id)
            category_name = entry.category if entry is not None else "unknown"
            legacy_by_category[category_name] = (
                legacy_by_category.get(category_name, 0) + count
            )
        for category in frozen:
            frozen_files.update(category.files)
        unresolved = [d for d in self.decisions if d.status == "unresolved"]
        return {
            "rename_target_categories_total": len(rename),
            "rename_target_categories_with_remaining": sum(
                1 for category in rename if category.remaining_count > 0
            ),
            "rename_target_occurrences_remaining": sum(
                c.remaining_count for c in rename
            ),
            "rename_target_files": len(remaining_files),
            "legacy_allowed_occurrences": sum(
                c.legacy_allowed_count for c in rename
            ),
            "legacy_allowed_files": len(legacy_files),
            "legacy_allowed_by_entry": dict(sorted(legacy_by_entry.items())),
            "legacy_allowed_by_category": dict(sorted(legacy_by_category.items())),
            "frozen_wire_categories_total": len(frozen),
            "frozen_wire_categories_with_hits": sum(1 for c in frozen if c.count > 0),
            "frozen_wire_occurrences": sum(c.count for c in frozen),
            "frozen_wire_files": len(frozen_files),
            "unresolved_decision_count": len(unresolved),
            "unresolved_decision_total": len(self.decisions),
            "unresolved_decision_ids": [decision.spec.id for decision in unresolved],
            "appendix_rows_parsed": len(self.appendix_rows),
            "categories_parsed": len(self.categories),
            "scanned_files": self.scanned_files,
            "binary_files_skipped": self.binary_skipped,
            "excluded_dir_names": sorted(EXCLUDED_DIR_NAMES),
            "excluded_dir_paths": sorted(EXCLUDED_RELATIVE_DIRS),
        }

    def to_json(self) -> dict:
        return {
            "schema_version": 1,
            "ok": self.ok,
            "check_mode": self.check_mode,
            "root": str(self.root),
            "appendix": {
                "path": str(self.prd_path),
                "rows_parsed": len(self.appendix_rows),
                "categories_parsed": len(self.categories),
                "frozen_row_targets": sorted(FROZEN_ROW_TARGETS),
                "rows": [
                    {
                        "target": row.target,
                        "category": row.category,
                        "line": row.line,
                        "frozen_declared": row.normalized_target in FROZEN_ROW_TARGETS,
                    }
                    for row in self.appendix_rows
                ],
            },
            "categories": {
                category_id: category.to_json()
                for category_id, category in self.categories.items()
            },
            "decisions": [decision.to_json() for decision in self.decisions],
            "legacy_allowlist": {
                "entry_count": len(LEGACY_ALLOWLIST),
                "entries": [
                    {
                        "id": entry.id,
                        "category": entry.category,
                        "reason": entry.reason,
                        "paths": list(entry.paths),
                        "scanner_categories": list(entry.scanner_categories),
                    }
                    for entry in LEGACY_ALLOWLIST
                ],
            },
            "summary": self.summary(),
            "errors": list(self.errors),
        }


def run_preflight(
    root: Path,
    prd_path: Path,
    *,
    max_samples: int = 5,
    check_mode: bool = False,
) -> PreflightResult:
    root = root.resolve()
    if not prd_path.is_absolute():
        prd_path = root / prd_path
    prd_path = prd_path.resolve()
    result = PreflightResult(root=root, prd_path=prd_path, check_mode=check_mode)

    parsed = parse_appendix_e(prd_path)
    result.appendix_rows = parsed.rows
    result.errors.extend(parsed.errors)
    result.decisions = detect_decisions(parsed.rows)

    if parsed.errors:
        return result

    categories, scanned_files, binary_skipped, scan_errors = scan_repository(
        root, max_samples=max_samples
    )
    result.categories = categories
    result.scanned_files = scanned_files
    result.binary_skipped = binary_skipped
    result.errors.extend(scan_errors)
    return result


def _display_path(path: Path, root: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return str(path)


def render_text(result: PreflightResult) -> str:
    lines: list[str] = []
    lines.append("M2 rename readiness preflight")
    lines.append(f"Repository: {result.root}")
    appendix_display = _display_path(result.prd_path, result.root)
    lines.append(
        f"Appendix E: {appendix_display} "
        f"({len(result.appendix_rows)} rows parsed, {len(result.categories)} categories)"
    )
    lines.append("")

    if result.errors:
        lines.append(
            f"Preflight errors: {len(result.errors)} (details on stderr / in --json)"
        )
        lines.append("")

    lines.append(
        "Rename-target categories (unallowlisted legacy occurrences still to "
        "replace; legacy-allowed occurrences are reported separately):"
    )
    rename_categories = [
        category
        for category in result.categories.values()
        if category.spec.disposition == "rename"
    ]
    if not rename_categories:
        lines.append("  (appendix E was not parsed; scan skipped)")
    for category in rename_categories:
        lines.append(
            f"  [RENAME] {category.spec.id} — {category.spec.title}: "
            f"remaining={category.remaining_count} "
            f"legacy-allowed={category.legacy_allowed_count} "
            f"total={category.count} across {len(category.files)} file(s)"
        )
        for sample in category.remaining_samples:
            lines.append(
                f"      {sample.path}:{sample.line}: {sample.text} [{sample.label}]"
            )
    lines.append("")

    summary_for_legacy = result.summary()
    lines.append(
        "Legacy-allowed accepted gate exceptions (excluded from remaining; "
        "--fail-on-remaining ignores these):"
    )
    legacy_by_category = summary_for_legacy["legacy_allowed_by_category"]
    if not legacy_by_category:
        lines.append("  (none)")
    for category_name, count in legacy_by_category.items():
        lines.append(
            f"  [LEGACY-ALLOWED] {category_name}: {count} occurrence(s)"
        )
    for entry_id, count in summary_for_legacy["legacy_allowed_by_entry"].items():
        entry = LEGACY_ALLOWLIST_BY_ID.get(entry_id)
        reason = entry.reason if entry is not None else "configured allowlist entry"
        category_name = entry.category if entry is not None else "unknown"
        lines.append(
            f"      {entry_id} ({category_name}): {count} — {reason}"
        )
    lines.append("")

    lines.append(
        "Frozen strings (must NOT change; excluded from rename-target counts):"
    )
    frozen_categories = [
        category
        for category in result.categories.values()
        if category.spec.disposition == "frozen"
    ]
    if not frozen_categories:
        lines.append("  (appendix E was not parsed; scan skipped)")
    for category in frozen_categories:
        lines.append(
            f"  [FROZEN] {category.spec.id} — {category.spec.title}: "
            f"{category.count} occurrence(s) in {len(category.files)} file(s)"
        )
        lines.append(f"      note: {category.spec.note}")
        for sample in category.samples:
            lines.append(
                f"      {sample.path}:{sample.line}: {sample.text} [{sample.label}]"
            )
    lines.append("")

    lines.append(
        f"Appendix E decision markers ({len(result.decisions)} tracked, "
        f"{sum(1 for d in result.decisions if d.status == 'unresolved')} unresolved):"
    )
    for decision in result.decisions:
        if decision.status == "unresolved":
            marker = f"marker: {decision.marker}" if decision.marker else "marker: declared"
            lines.append(
                f"  - {decision.spec.id} — {decision.spec.description}: "
                f"UNRESOLVED ({marker}) [{appendix_display}:{decision.line}]"
            )
        elif decision.resolution_marker:
            lines.append(
                f"  - {decision.spec.id} — {decision.spec.description}: "
                f"resolved (marker: {decision.resolution_marker}) [{appendix_display}:{decision.line}]"
            )
        else:
            lines.append(
                f"  - {decision.spec.id} — {decision.spec.description}: "
                f"resolved (no unresolved marker) [{appendix_display}:{decision.line}]"
            )
    lines.append("")

    summary = result.summary()
    lines.append("Summary:")
    lines.append(
        f"  scanned files: {summary['scanned_files']} "
        f"(binary skipped: {summary['binary_files_skipped']})"
    )
    lines.append(
        "  rename-target categories with remaining airhand identifiers: "
        f"{summary['rename_target_categories_with_remaining']}/"
        f"{summary['rename_target_categories_total']}"
    )
    lines.append(
        "  rename-target occurrences remaining (unallowlisted): "
        f"{summary['rename_target_occurrences_remaining']} across "
        f"{summary['rename_target_files']} file(s)"
    )
    lines.append(
        "  legacy-allowed accepted occurrences (excluded from remaining): "
        f"{summary['legacy_allowed_occurrences']} across "
        f"{summary['legacy_allowed_files']} file(s)"
    )
    lines.append(
        "  frozen-wire occurrences (must NOT change): "
        f"{summary['frozen_wire_occurrences']} across "
        f"{summary['frozen_wire_files']} file(s)"
    )
    lines.append(
        "  unresolved appendix E decisions: "
        f"{summary['unresolved_decision_count']}/"
        f"{summary['unresolved_decision_total']}"
    )
    lines.append("")

    if result.errors:
        lines.append(
            f"FAIL: rename readiness preflight has {len(result.errors)} error(s)"
        )
    else:
        mode = "--check " if result.check_mode else ""
        if summary["rename_target_occurrences_remaining"]:
            progress = (
                "unallowlisted rename-target occurrence(s) remain: "
                f"{summary['rename_target_occurrences_remaining']}"
            )
        else:
            progress = "no unallowlisted rename-target occurrences remain"
        lines.append(
            f"OK: rename readiness preflight passed ({mode}appendix E parsed, "
            f"scan completed, {progress}, "
            f"{summary['unresolved_decision_count']} unresolved decision(s))"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument(
        "--prd",
        type=Path,
        default=DEFAULT_PRD,
        help=f"appendix E document (default: {DEFAULT_PRD})",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help=(
            "CI preflight mode: remaining unallowlisted airhand occurrences do not "
            "fail --check; missing/malformed appendix E rows and scanner errors "
            "exit 1 (use --fail-on-remaining to enforce zero unallowlisted targets)"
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
        help="maximum file:line samples retained per category (default: 5)",
    )
    parser.add_argument(
        "--fail-on-remaining",
        action="store_true",
        help=(
            "exit 1 when any unallowlisted (not legacy-allowed or frozen) "
            "rename-target occurrence remains"
        ),
    )
    parser.add_argument(
        "--fail-on-unresolved",
        action="store_true",
        help="exit 1 when any appendix E decision marker is unresolved",
    )
    args = parser.parse_args(argv)

    if args.max_samples < 0:
        print("FAIL: --max-samples must be >= 0", file=sys.stderr)
        return 2

    result = run_preflight(
        args.root,
        args.prd,
        max_samples=args.max_samples,
        check_mode=args.check,
    )
    summary = result.summary()

    if args.json:
        print(json.dumps(result.to_json(), ensure_ascii=False, indent=2))
    else:
        print(render_text(result))
        for error in result.errors:
            print(f"FAIL: {error}", file=sys.stderr)

    if result.errors:
        if args.json:
            for error in result.errors:
                print(f"FAIL: {error}", file=sys.stderr)
        return 1

    if args.fail_on_remaining and summary["rename_target_occurrences_remaining"] > 0:
        print(
            "FAIL: --fail-on-remaining: "
            f"{summary['rename_target_occurrences_remaining']} unallowlisted "
            "rename-target occurrence(s) remain (legacy-allowed excluded)",
            file=sys.stderr,
        )
        return 1
    if args.fail_on_unresolved and summary["unresolved_decision_count"] > 0:
        print(
            "FAIL: --fail-on-unresolved: "
            f"{summary['unresolved_decision_count']} appendix E decision(s) unresolved",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
