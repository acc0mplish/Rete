#!/usr/bin/env python3
"""Tests for the M2 identifier single-source preflight checker.

Covers base identity schema/value validation, static Tauri fallback drift,
white_label.rs BASE_* constant drift, mobile resolver/web derivation drift,
derived iOS/Android/release identity site drift, unexpected hardcoded literal
detection, explicit allowlist handling and frozen wire string separation.
"""
from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ci/check_identity_single_source.py"

SPEC = importlib.util.spec_from_file_location("check_identity_single_source", SCRIPT)
checker = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = checker
SPEC.loader.exec_module(checker)

BASE_VALUES = {
    "schema_version": 1,
    "product_name": "Rete",
    "bundle_id": "app.rete.client",
    "application_id": "app.rete.android",
    "data_path": "rete",
    "service_identifier": "Rete",
    "virtual_device_identifier": "rete-virtual-display",
    "default_server": "127.0.0.1:7383",
    "update_channel_prefix": "stable",
    "update_asset_name": "Rete_{version}_{profile}_{target}",
}


def identity_json(**overrides) -> str:
    values = dict(BASE_VALUES)
    values.update(overrides)
    return json.dumps(values, indent=2) + "\n"


def white_label_rs(**overrides) -> str:
    values = {
        "BASE_DISPLAY_NAME": "Rete",
        "BASE_BUNDLE_ID": "app.rete.client",
        "BASE_APPLICATION_ID": "app.rete.android",
        "BASE_DATA_PATH": "rete",
        "BASE_SERVICE_IDENTIFIER": "Rete",
        "BASE_VIRTUAL_DEVICE_IDENTIFIER": "rete-virtual-display",
    }
    values.update(overrides)
    lines = ["// Base white-label constants."]
    for name, value in values.items():
        lines.append(f'pub const {name}: &str = "{value}";')
    return "\n".join(lines) + "\n"


def resolver_mjs(**overrides) -> str:
    values = {
        "DEFAULT_BASE_IDENTITY_RELATIVE": "client/build-identity.json",
        "BASE_IDENTITY_SCHEMA_VERSION": "1",
        "BASE_IDENTITY_FIELDS": list(BASE_VALUES),
        "derive_body": (
            "  const segments = bundleId.split(\".\");\n"
            "  if (segments.length >= 2) {\n"
            "    segments[segments.length - 1] = \"ios\";\n"
            "    return segments.join(\".\");\n"
            "  }\n"
            "  return `${bundleId}.ios`;\n"
        ),
    }
    values.update(overrides)
    fields = ",\n".join(f'  "{name}"' for name in values["BASE_IDENTITY_FIELDS"])
    return (
        "#!/usr/bin/env node\n"
        f'export const DEFAULT_BASE_IDENTITY_RELATIVE = "{values["DEFAULT_BASE_IDENTITY_RELATIVE"]}";\n'
        f'export const BASE_IDENTITY_SCHEMA_VERSION = {values["BASE_IDENTITY_SCHEMA_VERSION"]};\n'
        "const BASE_IDENTITY_FIELDS = [\n"
        f"{fields},\n"
        "];\n"
        "export function deriveIosBundleId(bundleId) {\n"
        f"{values['derive_body']}"
        "}\n"
    )


def web_branding_rs(raw_fields: list[str] | None = None, include_path: str | None = None) -> str:
    fields = raw_fields if raw_fields is not None else list(BASE_VALUES)
    include = include_path or "../../client/build-identity.json"
    body = "\n".join(f"    {name}: String," for name in fields)
    return (
        "use std::fs;\n"
        f'const BASE_IDENTITY_JSON: &str = include_str!("{include}");\n'
        "struct RawBaseIdentity {\n"
        f"{body}\n"
        "}\n"
    )


def project_yml(**overrides) -> str:
    values = {
        "bundle_id": "app.rete.ios",
        "display_name": "Rete",
        "data_path": "rete",
        "app_group": "group.app.rete.ios",
        "url_scheme": "rete",
    }
    values.update(overrides)
    return (
        "name: Rete\n"
        "settings:\n"
        "  base:\n"
        f"    RETE_BUNDLE_ID: {values['bundle_id']}\n"
        f"    RETE_DISPLAY_NAME: {values['display_name']}\n"
        f"    RETE_DATA_PATH: {values['data_path']}\n"
        f"    APP_GROUP: {values['app_group']}\n"
        "targets:\n"
        "  Rete:\n"
        "    entitlements:\n"
        "      properties:\n"
        f'        com.apple.security.application-groups: ["{values["app_group"]}"]\n'
        "    info:\n"
        "      properties:\n"
        f"        CFBundleURLSchemes: [{values['url_scheme']}]\n"
        "  ReteBroadcast:\n"
        "    entitlements:\n"
        "      properties:\n"
        f'        com.apple.security.application-groups: ["{values["app_group"]}"]\n'
    )


def shared_store_swift(app_group: str = "group.app.rete.ios") -> str:
    return (
        "enum SharedStore {\n"
        '    static let group: String = (Bundle.main.object(forInfoDictionaryKey: "ReteAppGroup") as? String)\n'
        f'        .flatMap {{ $0.isEmpty ? nil : $0 }} ?? "{app_group}"\n'
        "}\n"
        "enum IPC {\n"
        '    static let hostLive = "app.rete.ios.host.live"\n'
        '    static let hostCommand = "app.rete.ios.host.command"\n'
        "}\n"
    )


def app_model_swift(scheme: str = "rete") -> str:
    return (
        "func open(_ url: URL) {\n"
        f'    guard url.scheme == "{scheme}", url.host == "connect" else {{ return }}\n'
        "}\n"
    )


def share_view_swift(fallback: str = "app.rete.ios.broadcast") -> str:
    return (
        "let v = NSItemProvider()\n"
        'v.preferredExtension = (Bundle.main.object(forInfoDictionaryKey: "ReteBroadcastExtension") as? String)'
        f' ?? "{fallback}"\n'
    )


def updater_swift(template: str = "Rete_{version}_{profile}_{target}") -> str:
    return f'struct UpdateIdentity {{\n    static let baseTemplate = "{template}"\n}}\n'


def gradle_kts(
    namespace: str = "app.rete.android",
    debug_suffix: str = ".debug",
    archive_name: str = "Rete-$appVersion",
) -> str:
    return (
        "android {\n"
        f'    namespace = "{namespace}"\n'
        "    buildTypes {\n"
        "        debug {\n"
        f'            applicationIdSuffix = "{debug_suffix}"\n'
        "        }\n"
        "    }\n"
        "}\n"
        "base {\n"
        f'    archivesName.set("{archive_name}")\n'
        "}\n"
    )


def update_kt(
    template: str = "Rete_{version}_{profile}_{target}",
    manifest: str = "Rete-update.json",
) -> str:
    return (
        "package app.rete.android.core\n"
        "import app.rete.android.BuildConfig\n"
        "class UpdateIdentity {\n"
        "    companion object {\n"
        f'        const val BASE_TEMPLATE = "{template}"\n'
        "    }\n"
        "}\n"
        f'val manifest = "https://github.com/repo/releases/download/v1/{manifest}"\n'
    )


def sign_update_mjs(manifest: str = "Rete-update.json") -> str:
    return (
        "import { readFileSync } from \"node:fs\";\n"
        "const base = JSON.parse(readFileSync(fileURLToPath("
        "new URL(\"../../client/build-identity.json\", import.meta.url)), \"utf8\"));\n"
        f'writeFileSync(join(path, "{manifest}"), signed);\n'
    )


def release_yml(prefix: str = "Rete_", manifest: str = "Rete-update.json") -> str:
    return (
        "# Release assets\n"
        f"#   {manifest}\n"
        f'cp x "dist/{prefix}${{VERSION}}_${{RETE_PROFILE}}_windows-x64-setup.exe"\n'
        f'echo "| Windows | $(link \\"{prefix}${{v}}_${{RETE_PROFILE}}_windows-x64-setup.exe\\") |"\n'
        f'cp "dist/{prefix}${{VERSION}}_${{RETE_PROFILE}}_windows-x64-setup.exe" '
        f'"dist/{prefix}${{VERSION}}_windows-x64-setup.exe"\n'
        'name="rete-server_${VERSION}_linux-x64"\n'
    )


def install_rs(
    manifest: str = "Rete-update.json",
    staged: str = ".Rete-update-",
    old: str = ".Rete-old-",
) -> str:
    return (
        "fn manifest_url() -> String {\n"
        f'    format!("https://example/{{}}/{manifest}", version)\n'
        "}\n"
        "mod macos {\n"
        f'    pub(super) const STAGED: &str = "{staged}";\n'
        f'    pub(super) const OLD: &str = "{old}";\n'
        "}\n"
    )


def fixture_files(**overrides) -> dict[str, str]:
    files = {
        "client/build-identity.json": identity_json(),
        "client/src-tauri/tauri.conf.json": (
            '{\n  "productName": "Rete",\n  "identifier": "app.rete.client"\n}\n'
        ),
        "crates/rete-module/src/entitlement/white_label.rs": white_label_rs(),
        "scripts/mobile/white-label-config.mjs": resolver_mjs(),
        "web/src/branding.rs": web_branding_rs(),
        "ios/project.yml": project_yml(),
        "ios/Shared/SharedStore.swift": shared_store_swift(),
        "ios/Rete/Core/AppModel.swift": app_model_swift(),
        "ios/Rete/UI/ShareView.swift": share_view_swift(),
        "ios/Rete/Core/Updater.swift": updater_swift(),
        "android/app/build.gradle.kts": gradle_kts(),
        "android/app/src/main/java/app/rete/android/core/Update.kt": update_kt(),
        ".github/scripts/sign-update.mjs": sign_update_mjs(),
        ".github/workflows/release.yml": release_yml(),
        "client/src-tauri/src/update/install.rs": install_rs(),
    }
    for key, value in overrides.items():
        rel = key.replace("__", "/")
        if value is None:
            files.pop(rel, None)
        else:
            files[rel] = value
    return files


class IdentityCheckerTestCase(unittest.TestCase):
    def make_fixture(self, files: dict[str, str] | None = None) -> Path:
        temp = tempfile.TemporaryDirectory(prefix="rete-identity-")
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for rel, content in (files if files is not None else fixture_files()).items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        return root

    def run_script(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def run_fixture(
        self, root: Path, *extra: str
    ) -> tuple[subprocess.CompletedProcess[str], dict]:
        proc = self.run_script("--root", str(root), "--check", "--json", *extra)
        try:
            data = json.loads(proc.stdout)
        except json.JSONDecodeError:
            self.fail(f"invalid JSON output: {proc.stdout!r}\nstderr: {proc.stderr!r}")
        return proc, data

    def check_by_id(self, data: dict, check_id: str) -> dict:
        return next(check for check in data["checks"] if check["id"] == check_id)

    def assert_fixture_fails(
        self,
        check_id: str,
        needle: str,
        overrides: dict[str, str | None],
        *,
        expect_unexpected: bool = False,
    ) -> dict:
        root = self.make_fixture(fixture_files(**overrides))
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertFalse(data["ok"])
        check = self.check_by_id(data, check_id)
        self.assertFalse(check["ok"], check)
        self.assertTrue(
            any(needle in error for error in check["errors"]),
            f"expected {needle!r} in {check['errors']}",
        )
        if expect_unexpected:
            self.assertGreater(data["scan"]["unexpected_occurrences"], 0)
        return data


class RepositoryIntegrationTests(IdentityCheckerTestCase):
    def setUp(self) -> None:
        identity = json.loads(
            (ROOT / "client/build-identity.json").read_text(encoding="utf-8")
        )
        if any(
            identity.get(field) != expected
            for field, expected in checker.EXPECTED_BASE_IDENTITY_VALUES.items()
        ):
            self.skipTest(
                "checked-in repository still carries legacy base identity values; "
                "integration expectations are post-merge"
            )

    def test_checked_in_repository_passes_check_mode(self) -> None:
        proc = self.run_script(
            "--root", str(ROOT), "--check", "--json", "--max-samples", "50"
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["ok"], data["errors"])
        self.assertEqual(data["summary"]["errors"], 0)
        self.assertEqual(data["summary"]["unexpected_occurrences"], 0)
        self.assertGreater(data["summary"]["scanned_files"], 0)
        check_ids = {check["id"] for check in data["checks"]}
        self.assertEqual(
            check_ids,
            {
                "base-identity",
                "tauri-fallback",
                "white-label-base-constants",
                "web-branding-derivation",
                "mobile-resolver-derivation",
                "ios-derived-sites",
                "android-derived-sites",
                "release-derived-sites",
            },
        )
        self.assertTrue(all(check["ok"] for check in data["checks"]))
        categories = data["allowlist"]["categories"]
        for category in (
            "frozen-wire",
            "historical-doc",
            "test-fixture",
            "generated",
            "package-path",
            "validated-site",
            "documented-internal",
        ):
            self.assertIn(category, categories)
        frozen_tokens = {
            entry["token"]
            for entry in data["allowlist"]["entries"]
            if entry["category"] == "frozen-wire"
        }
        self.assertIn("rete/1", frozen_tokens)
        self.assertIn("rete-direct/1", frozen_tokens)
        self.assertGreater(data["scan"]["frozen_occurrences"], 0)

    def test_checked_in_repository_text_output_is_clear(self) -> None:
        proc = self.run_script("--root", str(ROOT), "--check")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("Identifier single-source preflight", proc.stdout)
        self.assertIn("OK: identifier single-source preflight passed", proc.stdout)
        self.assertIn("canonical CI gate identity-single-source", proc.stdout)
        self.assertIn("frozen wire/persisted occurrences", proc.stdout)
        self.assertIn("unexpected hardcoded occurrences: 0", proc.stdout)


class BaseIdentityValidationTests(IdentityCheckerTestCase):
    def test_validate_base_identity_schema_and_value_rules(self) -> None:
        values, errors = checker.validate_base_identity(dict(BASE_VALUES))
        self.assertEqual(errors, [])
        self.assertEqual(values, BASE_VALUES)

        cases = [
            ({**BASE_VALUES, "unknown": "x"}, "unknown field"),
            ({k: v for k, v in BASE_VALUES.items() if k != "default_server"}, "missing field"),
            ({**BASE_VALUES, "schema_version": 2}, "schema_version"),
            ({**BASE_VALUES, "schema_version": True}, "schema_version"),
            ({**BASE_VALUES, "bundle_id": "rete"}, "bundle_id"),
            ({**BASE_VALUES, "application_id": "app..android"}, "application_id"),
            ({**BASE_VALUES, "data_path": "CON"}, "reserved Windows device name"),
            ({**BASE_VALUES, "default_server": "127.0.0.1:70000"}, "invalid port"),
            ({**BASE_VALUES, "default_server": "bad host:4433"}, "default_server"),
            ({**BASE_VALUES, "update_channel_prefix": "beta"}, "update_channel_prefix"),
            ({**BASE_VALUES, "update_asset_name": "Rete_{version}"}, "missing {target}"),
            (
                {**BASE_VALUES, "update_asset_name": "Rete_{version}_{brand}"},
                "unknown placeholder",
            ),
            (
                {**BASE_VALUES, "update_asset_name": "Rete_{version}_{version}"},
                "duplicate placeholder",
            ),
            (
                {**BASE_VALUES, "update_asset_name": "Rete_{version}{target}"},
                "adjacent placeholders",
            ),
            (
                {**BASE_VALUES, "update_asset_name": "Rete_{version}_{profile}_{profile}_{target}"},
                "duplicate placeholder",
            ),
            (
                {**BASE_VALUES, "update_asset_name": "Rete_{version}-{profile}_{target}"},
                "must be bounded",
            ),
            (
                {**BASE_VALUES, "update_asset_name": "Rete_{version}_{profile}x_{target}"},
                "must be bounded",
            ),
        ]
        for raw, needle in cases:
            with self.subTest(needle=needle, raw=raw):
                _, errors = checker.validate_base_identity(raw)
                self.assertTrue(errors, raw)
                self.assertTrue(
                    any(needle in error for error in errors), (needle, errors)
                )

    def test_invalid_base_identity_reports_errors_and_skips_dependent_checks(self) -> None:
        root = self.make_fixture(
            fixture_files(**{"client/build-identity.json": identity_json(schema_version=2)})
        )
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1)
        self.assertFalse(data["ok"])
        self.assertEqual(len(data["checks"]), 1)
        self.assertEqual(data["checks"][0]["id"], "base-identity")
        self.assertTrue(
            any("schema_version" in error for error in data["checks"][0]["errors"])
        )
        self.assertIsNone(data["scan"])
        self.assertTrue(data["summary"]["skipped_due_to_identity_error"])
        self.assertIn("skipped", proc.stderr + proc.stdout)

    def test_missing_base_identity_file_fails_clearly(self) -> None:
        root = self.make_fixture(
            fixture_files(**{"client/build-identity.json": None})
        )
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1)
        self.assertFalse(data["ok"])
        self.assertTrue(
            any(
                "cannot read" in error or "base identity" in error
                for error in data["checks"][0]["errors"]
            ),
            data["checks"][0]["errors"],
        )

    def test_base_identity_contract_values_reject_legacy_values(self) -> None:
        for field, value in (
            ("product_name", "Airhand"),
            ("bundle_id", "app.airhand.client"),
            ("application_id", "app.airhand.android"),
            ("data_path", "airhand"),
            ("service_identifier", "Airhand"),
            ("virtual_device_identifier", "airhand-virtual-display"),
            ("update_asset_name", "Airhand_{version}_{profile}_{target}"),
        ):
            with self.subTest(field=field):
                root = self.make_fixture(
                    fixture_files(
                        **{"client/build-identity.json": identity_json(**{field: value})}
                    )
                )
                proc, data = self.run_fixture(root)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertFalse(data["ok"])
                self.assertEqual(len(data["checks"]), 1)
                self.assertEqual(data["checks"][0]["id"], "base-identity")
                self.assertTrue(
                    any(field in error for error in data["checks"][0]["errors"]),
                    data["checks"][0]["errors"],
                )
                self.assertTrue(data["summary"]["skipped_due_to_identity_error"])


class DriftDetectionTests(IdentityCheckerTestCase):
    def test_tauri_static_fallback_drift_fails(self) -> None:
        self.assert_fixture_fails(
            "tauri-fallback",
            "does not match",
            {
                "client/src-tauri/tauri.conf.json": (
                    '{"productName": "Airhand", "identifier": "app.airhand.client"}\n'
                )
            },
        )

    def test_white_label_base_constants_drift_missing_and_unknown_fail(self) -> None:
        self.assert_fixture_fails(
            "white-label-base-constants",
            "BASE_BUNDLE_ID",
            {
                "crates/rete-module/src/entitlement/white_label.rs": white_label_rs(
                    BASE_BUNDLE_ID="app.airhand.client"
                )
            },
        )
        missing = white_label_rs().replace(
            'pub const BASE_DISPLAY_NAME: &str = "Rete";\n', ""
        )
        self.assert_fixture_fails(
            "white-label-base-constants",
            "missing required constant BASE_DISPLAY_NAME",
            {"crates/rete-module/src/entitlement/white_label.rs": missing},
        )
        unknown = white_label_rs() + 'pub const BASE_UNMAPPED: &str = "x";\n'
        self.assert_fixture_fails(
            "white-label-base-constants",
            "unrecognized BASE_* constant BASE_UNMAPPED",
            {"crates/rete-module/src/entitlement/white_label.rs": unknown},
        )

    def test_mobile_resolver_drift_fails(self) -> None:
        self.assert_fixture_fails(
            "mobile-resolver-derivation",
            "DEFAULT_BASE_IDENTITY_RELATIVE",
            {"scripts/mobile/white-label-config.mjs": resolver_mjs(DEFAULT_BASE_IDENTITY_RELATIVE="other.json")},
        )
        self.assert_fixture_fails(
            "mobile-resolver-derivation",
            "BASE_IDENTITY_FIELDS differs",
            {
                "scripts/mobile/white-label-config.mjs": resolver_mjs(
                    BASE_IDENTITY_FIELDS=list(BASE_VALUES)[:-1]
                )
            },
        )
        self.assert_fixture_fails(
            "mobile-resolver-derivation",
            "BASE_IDENTITY_SCHEMA_VERSION",
            {
                "scripts/mobile/white-label-config.mjs": resolver_mjs(
                    BASE_IDENTITY_SCHEMA_VERSION="2"
                )
            },
        )
        self.assert_fixture_fails(
            "mobile-resolver-derivation",
            "deriveIosBundleId",
            {
                "scripts/mobile/white-label-config.mjs": resolver_mjs(
                    derive_body="  return `${bundleId}.ios`;\n"
                )
            },
        )

    def test_web_branding_drift_fails(self) -> None:
        self.assert_fixture_fails(
            "web-branding-derivation",
            "include_str!",
            {
                "web/src/branding.rs": web_branding_rs(
                    include_path="../../client/other-identity.json"
                )
            },
        )
        self.assert_fixture_fails(
            "web-branding-derivation",
            "RawBaseIdentity fields differ",
            {
                "web/src/branding.rs": web_branding_rs(
                    raw_fields=list(BASE_VALUES)[:-1]
                )
            },
        )

    def test_ios_derived_site_drift_fails(self) -> None:
        cases = [
            (
                "RETE_BUNDLE_ID",
                {"ios/project.yml": project_yml(bundle_id="app.airhand.ios")},
            ),
            (
                "RETE_DISPLAY_NAME",
                {"ios/project.yml": project_yml(display_name="Airhand")},
            ),
            (
                "RETE_DATA_PATH",
                {"ios/project.yml": project_yml(data_path="airhand")},
            ),
            (
                "APP_GROUP",
                {"ios/project.yml": project_yml(app_group="group.app.airhand.ios")},
            ),
            (
                "CFBundleURLSchemes",
                {"ios/project.yml": project_yml(url_scheme="airhand")},
            ),
            (
                "App Group fallback",
                {"ios/Shared/SharedStore.swift": shared_store_swift("group.app.airhand.ios")},
            ),
            (
                "URL scheme",
                {"ios/Rete/Core/AppModel.swift": app_model_swift("airhand")},
            ),
            (
                "broadcast extension fallback",
                {
                    "ios/Rete/UI/ShareView.swift": share_view_swift(
                        "app.airhand.ios.broadcast"
                    )
                },
            ),
            (
                "baseTemplate",
                {
                    "ios/Rete/Core/Updater.swift": updater_swift(
                        "Airhand_{version}_{profile}_{target}"
                    )
                },
            ),
        ]
        for needle, overrides in cases:
            with self.subTest(needle=needle):
                self.assert_fixture_fails(
                    "ios-derived-sites", needle, overrides
                )

    def test_android_derived_site_drift_fails(self) -> None:
        cases = [
            (
                "namespace",
                {"android/app/build.gradle.kts": gradle_kts(namespace="app.airhand.android")},
            ),
            (
                "applicationIdSuffix",
                {"android/app/build.gradle.kts": gradle_kts(debug_suffix=".beta")},
            ),
            (
                "archivesName",
                {"android/app/build.gradle.kts": gradle_kts(archive_name="Other-$appVersion")},
            ),
            (
                "BASE_TEMPLATE",
                {
                    "android/app/src/main/java/app/rete/android/core/Update.kt": update_kt(
                        template="Airhand_{version}_{profile}_{target}"
                    )
                },
            ),
            (
                "update manifest",
                {
                    "android/app/src/main/java/app/rete/android/core/Update.kt": update_kt(
                        manifest="Airhand-update.json"
                    )
                },
            ),
        ]
        for needle, overrides in cases:
            with self.subTest(needle=needle):
                self.assert_fixture_fails(
                    "android-derived-sites", needle, overrides
                )

    def test_legacy_update_asset_aliases_are_rejected(self) -> None:
        files = fixture_files(
            **{
                "ios/Rete/Core/Updater.swift": updater_swift(
                    "Airhand_{version}_{profile}_{target}"
                ),
                "android/app/src/main/java/app/rete/android/core/Update.kt": update_kt(
                    template="Airhand_{version}_{profile}_{target}",
                    manifest="Airhand-update.json",
                ),
                ".github/scripts/sign-update.mjs": sign_update_mjs(
                    "Airhand-update.json"
                ),
                ".github/workflows/release.yml": release_yml(
                    manifest="Airhand-update.json",
                    prefix="Airhand_",
                ),
                "client/src-tauri/src/update/install.rs": install_rs(
                    manifest="Airhand-update.json",
                    staged=".Airhand-update-",
                    old=".Airhand-old-",
                ),
            }
        )
        root = self.make_fixture(files)
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertFalse(data["ok"])
        for check_id in (
            "ios-derived-sites",
            "android-derived-sites",
            "release-derived-sites",
        ):
            self.assertFalse(self.check_by_id(data, check_id)["ok"], check_id)

    def test_release_derived_site_drift_fails(self) -> None:
        cases = [
            (
                "update manifest",
                {".github/scripts/sign-update.mjs": sign_update_mjs("Rete-release.json")},
            ),
            (
                "build-identity.json",
                {".github/scripts/sign-update.mjs": sign_update_mjs().replace(
                    "client/build-identity.json", "client/other.json"
                )},
            ),
            (
                "artifact prefix",
                {".github/workflows/release.yml": release_yml(prefix="Other_")},
            ),
            (
                "artifact prefix",
                {".github/workflows/release.yml": release_yml(prefix="Airhand_")},
            ),
            (
                "update manifest",
                {".github/workflows/release.yml": release_yml(manifest="Rete-update-v2.json")},
            ),
            (
                "update manifest",
                {"client/src-tauri/src/update/install.rs": install_rs(manifest="Rete-update-v2.json")},
            ),
            (
                "STAGED prefix",
                {"client/src-tauri/src/update/install.rs": install_rs(staged=".Other-update-")},
            ),
            (
                "OLD prefix",
                {"client/src-tauri/src/update/install.rs": install_rs(old=".Other-old-")},
            ),
        ]
        for needle, overrides in cases:
            with self.subTest(needle=needle, overrides=overrides):
                self.assert_fixture_fails(
                    "release-derived-sites", needle, overrides
                )


class ScannerTests(IdentityCheckerTestCase):
    def test_unexpected_hardcoded_literal_fails_check_mode_but_not_informational(self) -> None:
        root = self.make_fixture(
            fixture_files(**{"src/extra.rs": 'const X: &str = "app.rete.client";\n'})
        )
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertFalse(data["ok"])
        self.assertEqual(data["scan"]["unexpected_occurrences"], 1)
        sample = data["scan"]["unexpected_samples"][0]
        self.assertEqual(sample["path"], "src/extra.rs")
        self.assertEqual(sample["literal"], "bundle_id")
        self.assertEqual(sample["text"], "app.rete.client")

        informational = self.run_script("--root", str(root), "--json")
        self.assertEqual(informational.returncode, 0, informational.stderr)
        info_data = json.loads(informational.stdout)
        self.assertTrue(info_data["ok"])
        self.assertEqual(info_data["summary"]["unexpected_occurrences"], 1)
        self.assertEqual(info_data["summary"]["mode"], "informational")
        text = self.run_script("--root", str(root))
        self.assertEqual(text.returncode, 0)
        self.assertIn("informational mode", text.stdout)
        self.assertIn("src/extra.rs", text.stdout)

    def test_unexpected_product_default_server_and_template_literals_are_detected(self) -> None:
        files = fixture_files(
            **{
                "src/config.ts": (
                    'export const config = {\n'
                    '  productName: "Rete",\n'
                    '  server: "127.0.0.1:7383",\n'
                    '  template: "Rete_{version}_{profile}_{target}",\n'
                    "};\n"
                )
            }
        )
        root = self.make_fixture(files)
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1)
        literals = {
            sample["literal"] for sample in data["scan"]["unexpected_samples"]
        }
        self.assertEqual(
            literals,
            {"product_name", "default_server", "update_asset_name"},
        )

    def test_allowlisted_docs_tests_package_paths_and_line_entries(self) -> None:
        files = fixture_files(
            **{
                "docs/historical.md": "Old bundle app.rete.client\n",
                "client/tests/foo.test.ts": 'const id = "app.rete.client";\n',
                "android/app/src/main/java/app/rete/android/NewThing.kt": (
                    "package app.rete.android.ui\n"
                    'const val LITERAL = "app.rete.android.extra"\n'
                ),
                "ios/Rete/App.swift": "// app.rete.ios in a comment\n",
            }
        )
        root = self.make_fixture(files)
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(data["scan"]["unexpected_occurrences"], 1)
        sample = data["scan"]["unexpected_samples"][0]
        self.assertEqual(
            sample["path"],
            "android/app/src/main/java/app/rete/android/NewThing.kt",
        )
        self.assertEqual(sample["line"], 2)
        hits = data["scan"]["file_hits_by_entry"]
        self.assertIn("historical-docs", hits)
        self.assertIn("client-tests", hits)
        self.assertGreater(data["scan"]["allowed_by_category"]["package-path"], 0)

    def test_custom_allowlist_entry_allows_matching_site_only(self) -> None:
        root = self.make_fixture(
            fixture_files(
                **{
                    "src/extra.rs": (
                        'const A: &str = "app.rete.client";\n'
                        'const B: &str = "127.0.0.1:7383";\n'
                    )
                }
            )
        )
        base_scan = checker.scan_repository(root, BASE_VALUES, max_samples=10)
        self.assertEqual(base_scan.unexpected_occurrences, 2)
        custom = checker.AllowlistEntry(
            id="test-custom",
            category="test-custom",
            path="src/extra.rs",
            literal="bundle_id",
            line_pattern=r"const A:",
            reason="test allowlist",
        )
        allowed_scan = checker.scan_repository(
            root,
            BASE_VALUES,
            max_samples=10,
            allowlist=checker.ALLOWLIST + (custom,),
        )
        self.assertEqual(allowed_scan.unexpected_occurrences, 1)
        self.assertEqual(allowed_scan.allowed_by_entry.get("test-custom"), 1)
        self.assertEqual(
            allowed_scan.unexpected_samples[0].literal, "default_server"
        )

    def test_frozen_wire_strings_are_allowed_and_reported(self) -> None:
        frozen_lines = [
            'pub const ALPN: &[u8] = b"rete/1";',
            'pub const DIRECT: &[u8] = b"rete-direct/1";',
            'pub const PROLOGUE: &[u8] = b"rete e2e 9";',
            'pub const PAIRING: &[u8] = b"rete pairing 9";',
            'pub const KEY: &str = "rete control datagram";',
            'pub const DPAPI: &str = "rete control code secret v1";',
        ]
        root = self.make_fixture(
            fixture_files(**{"src/proto.rs": "\n".join(frozen_lines) + "\n"})
        )
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"], data["errors"])
        scan = data["scan"]
        self.assertEqual(scan["unexpected_occurrences"], 0)
        self.assertEqual(scan["frozen_occurrences"], len(frozen_lines))
        for token in (
            "rete/1",
            "rete-direct/1",
            "rete e2e 9",
            "rete pairing 9",
            "rete control datagram",
            "rete control code secret v1",
        ):
            self.assertEqual(scan["frozen_by_token"].get(token), 1)
        labels = {sample["label"] for sample in scan["frozen_samples"]}
        self.assertTrue(all("frozen wire string" in label for label in labels))
        frozen_allowlist = {
            entry["token"]
            for entry in data["allowlist"]["entries"]
            if entry["category"] == "frozen-wire"
        }
        self.assertIn("rete/1", frozen_allowlist)
        self.assertIn("rete control code secret v1", frozen_allowlist)

    def test_frozen_strings_do_not_hide_unexpected_base_literal(self) -> None:
        files = fixture_files(
            **{
                "src/proto.rs": (
                    'pub const ALPN: &[u8] = b"rete/1";\n'
                    'pub const BUNDLE: &str = "app.rete.client";\n'
                )
            }
        )
        root = self.make_fixture(files)
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(data["scan"]["frozen_occurrences"], 1)
        self.assertEqual(data["scan"]["unexpected_occurrences"], 1)
        self.assertEqual(
            data["scan"]["unexpected_samples"][0]["literal"], "bundle_id"
        )

    def test_rust_cfg_test_modules_are_not_scanned_as_production(self) -> None:
        files = fixture_files(
            **{
                "src/lib.rs": (
                    'const PROD: &str = "app.rete.client";\n'
                    "#[cfg(test)]\n"
                    "mod tests {\n"
                    '    const TEST: &str = "app.rete.client";\n'
                    '    const RAW: &str = r#"[{"a":"{"}]"#;\n'
                    "}\n"
                )
            }
        )
        root = self.make_fixture(files)
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(data["scan"]["unexpected_occurrences"], 1)
        self.assertEqual(data["scan"]["unexpected_samples"][0]["line"], 1)

    def test_rust_out_of_line_cfg_test_module_does_not_mask_production(self) -> None:
        files = fixture_files(
            **{
                "src/out_of_line.rs": (
                    "#[cfg(test)]\n"
                    "mod tests;\n"
                    'const PROD: &str = "app.rete.client";\n'
                    "#[cfg(test)]\n"
                    "mod inline_tests {\n"
                    '    const TEST: &str = "app.rete.client";\n'
                    "}\n"
                    'const PROD2: &str = "127.0.0.1:7383";\n'
                ),
                "src/same_line.rs": (
                    "#[cfg(test)] mod tests;\n"
                    'const PROD: &str = "app.rete.client";\n'
                ),
                "src/with_attrs.rs": (
                    "#[cfg(test)]\n"
                    "#[allow(dead_code)]\n"
                    "mod tests;\n"
                    'const PROD: &str = "app.rete.client";\n'
                ),
            }
        )
        root = self.make_fixture(files)
        proc, data = self.run_fixture(root)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertEqual(data["scan"]["unexpected_occurrences"], 4)
        located = {
            (sample["path"], sample["line"], sample["literal"])
            for sample in data["scan"]["unexpected_samples"]
        }
        self.assertEqual(
            located,
            {
                ("src/out_of_line.rs", 3, "bundle_id"),
                ("src/out_of_line.rs", 8, "default_server"),
                ("src/same_line.rs", 2, "bundle_id"),
                ("src/with_attrs.rs", 4, "bundle_id"),
            },
        )

    def test_real_out_of_line_cfg_test_files_keep_production_visible(self) -> None:
        def load_mask(rel: str) -> tuple[list[str], list[bool]]:
            path = ROOT / rel
            lines = path.read_text(encoding="utf-8").splitlines()
            return lines, checker._rust_production_mask(lines)

        def line_number(lines: list[str], needle: str) -> int:
            return next(index + 1 for index, line in enumerate(lines) if needle in line)

        cases = [
            ("server/src/broker/mod.rs", "mod tokens;", "const HANDSHAKE_TIMEOUT"),
            ("client/src-tauri/src/host/wayland.rs", "pub(crate) mod wlr;", "const BUS"),
            ("crates/rete-link/src/host/mod.rs", "pub mod limits;", "pub mod limits;"),
        ]
        for rel, visible_needle, second_needle in cases:
            with self.subTest(rel=rel):
                lines, mask = load_mask(rel)
                self.assertTrue(mask[line_number(lines, visible_needle) - 1])
                self.assertTrue(mask[line_number(lines, second_needle) - 1])
        lines, mask = load_mask("server/src/broker/mod.rs")
        self.assertFalse(mask[line_number(lines, "mod tests;") - 1])
        lines, mask = load_mask("crates/rete-link/src/secure.rs")
        self.assertFalse(mask[line_number(lines, "mod m0_14;") - 1])
        self.assertFalse(mask[line_number(lines, "mod m0_22;") - 1])
        self.assertFalse(mask[line_number(lines, "mod tests {") - 1])
        lines, mask = load_mask("client/src-tauri/src/host/wayland.rs")
        self.assertFalse(mask[line_number(lines, "mod portal_test;") - 1])
        lines, mask = load_mask("client/src-tauri/src/host/capture/wayland.rs")
        self.assertFalse(mask[line_number(lines, "mod tests {") - 1])
        lines, mask = load_mask("client/src-tauri/src/host/mod.rs")
        test_body = line_number(lines, "async fn restarted_host_reclaims_the_current_code")
        self.assertFalse(mask[test_body - 1])

    def test_product_name_fallback_default_realm_ua_and_directory_forms_detected(self) -> None:
        cases = [
            ("ternary", "src/fallback.swift", 'let x = flag ? "Rete" : value\n'),
            ("coalesce", "src/fallback.swift", 'let x = value ?? "Rete"\n'),
            ("kotlin-default", "src/Default.kt", 'fun write(text: String, label: String = "Rete") {}\n'),
            (
                "kotlin-ifempty",
                "src/Default.kt",
                'val name = raw.ifEmpty { "Rete" }\n',
            ),
            (
                "swift-directory",
                "src/Dirs.swift",
                'let d = base.appendingPathComponent("Rete", isDirectory: true)\n',
            ),
            (
                "kotlin-directory",
                "src/Clip.kt",
                'val rel = listOf(Environment.DIRECTORY_DOWNLOADS, "Rete") + dirs\n',
            ),
            (
                "realm",
                "src/auth.rs",
                'HeaderValue::from_static(r#"Basic realm="Rete", charset="UTF-8""#)\n',
            ),
            ("realm-message", "src/auth.rs", '"Rete: password required",\n'),
            (
                "user-agent",
                "src/Update.kt",
                'c.setRequestProperty("User-Agent", "Rete/${version} (android)")\n',
            ),
        ]
        for form, rel, content in cases:
            with self.subTest(form=form):
                root = self.make_fixture(fixture_files(**{rel.replace("/", "__"): content}))
                scan = checker.scan_repository(root, BASE_VALUES, max_samples=10)
                self.assertEqual(scan.unexpected_occurrences, 1, scan.unexpected_samples)
                self.assertEqual(scan.unexpected_samples[0].literal, "product_name")
                self.assertEqual(scan.unexpected_samples[0].path, rel)

    def test_localization_product_entries_fail_unless_current_key_allowlisted(self) -> None:
        cases = [
            (
                "swift-l10n",
                "ios/Shared/L10n.swift",
                '"new_setup_key": "Rete connects devices",\n',
            ),
            (
                "android-strings",
                "android/app/src/main/res/values/strings.xml",
                '<string name="new_setup_key">Rete connects devices</string>\n',
            ),
            (
                "client-locales",
                "client/src/locales/en.ts",
                '"new.setup.key": "Rete connects devices",\n',
            ),
        ]
        for form, rel, content in cases:
            with self.subTest(form=form):
                root = self.make_fixture(fixture_files(**{rel.replace("/", "__"): content}))
                scan = checker.scan_repository(root, BASE_VALUES, max_samples=10)
                self.assertEqual(scan.unexpected_occurrences, 1, scan.unexpected_samples)
                self.assertEqual(scan.unexpected_samples[0].literal, "product_name")

        allowed = fixture_files(
            **{
                "ios__Shared__L10n.swift": '"pairing_hint": "Use Rete on both devices",\n',
            }
        )
        root = self.make_fixture(allowed)
        scan = checker.scan_repository(root, BASE_VALUES, max_samples=10)
        self.assertEqual(scan.unexpected_occurrences, 0, scan.unexpected_samples)
        self.assertGreater(scan.allowed_by_entry.get("ios-l10n-product-strings", 0), 0)

    def test_unexpected_rete_product_and_service_literals_still_fail(self) -> None:
        root = self.make_fixture(
            fixture_files(
                **{
                    "src/new.ts": (
                        'export const productName = "Rete";\n'
                        'export const serviceIdentifier = "Rete";\n'
                    )
                }
            )
        )
        scan = checker.scan_repository(root, BASE_VALUES, max_samples=10)
        self.assertEqual(scan.unexpected_occurrences, 2, scan.unexpected_samples)
        self.assertEqual(
            {sample.literal for sample in scan.unexpected_samples},
            {"product_name", "service_identifier"},
        )

    def test_winsvc_product_name_sites_are_allowlisted(self) -> None:
        root = self.make_fixture(
            fixture_files(
                **{
                    "client/src-tauri/src/winsvc/mod.rs": (
                        'const QUIT: &str = r"Local\\Rete.Quit";\n'
                        'const NAME: &str = "Rete";\n'
                    )
                }
            )
        )
        scan = checker.scan_repository(root, BASE_VALUES, max_samples=10)
        self.assertEqual(scan.unexpected_occurrences, 0, scan.unexpected_samples)
        self.assertGreaterEqual(
            scan.allowed_by_entry.get("winsvc-product-name-sites", 0), 1
        )

    def test_data_path_service_identifier_and_update_channel_literals_detected(self) -> None:
        cases = [
            ("data-path-key", "src/path.ts", 'const dataPath = "rete";\n', "data_path"),
            ("url-scheme", "src/scheme.swift", 'let ok = url.scheme == "rete"\n', "data_path"),
            (
                "service-identifier",
                "src/service.ts",
                'const serviceIdentifier = "Rete";\n',
                "service_identifier",
            ),
            (
                "update-channel",
                "src/channel.ts",
                'const updateChannelPrefix = "stable";\n',
                "update_channel_prefix",
            ),
        ]
        for form, rel, content, expected_literal in cases:
            with self.subTest(form=form):
                root = self.make_fixture(fixture_files(**{rel.replace("/", "__"): content}))
                scan = checker.scan_repository(root, BASE_VALUES, max_samples=10)
                self.assertEqual(scan.unexpected_occurrences, 1, scan.unexpected_samples)
                self.assertEqual(scan.unexpected_samples[0].literal, expected_literal)


if __name__ == "__main__":
    unittest.main()
