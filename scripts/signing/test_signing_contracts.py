#!/usr/bin/env python3
"""Contract tests for M2-10 macOS/iOS signing and notarization wiring.

Covers static release configuration (Tauri macOS config, release workflow,
iOS project/scripts, asset naming) and fail-closed behavior of the shell
wrappers when credentials are missing. Real Developer ID/notary/Apple signing
is external and covered by docs/prd/M2-10-evidence-report.md.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


class SigningConfigContractTests(unittest.TestCase):
    def test_tauri_macos_config_has_no_adhoc_default(self) -> None:
        config = json.loads(read("client/src-tauri/tauri.macos.conf.json"))
        macos = config["bundle"]["macOS"]
        self.assertNotIn("signingIdentity", macos)
        self.assertTrue(macos["hardenedRuntime"])
        self.assertEqual(macos["entitlements"], "Entitlements.plist")
        self.assertEqual(macos["infoPlist"], "Info.full.plist")
        self.assertIn("app", config["bundle"]["targets"])
        self.assertIn("dmg", config["bundle"]["targets"])

    def test_release_workflow_has_signing_notarization_and_validation(self) -> None:
        workflow = read(".github/workflows/release.yml")
        asset_prefix = "Rete_" + "${VERSION}_${RETE_PROFILE}_"
        required = [
            "node scripts/signing/check-release-credentials.mjs macos",
            "node scripts/signing/check-release-credentials.mjs ios",
            "scripts/signing/macos-keychain.sh",
            "scripts/signing/macos-sign-notarize.sh",
            "APPLE_SIGNING_IDENTITY: ${{ secrets.RETE_MACOS_SIGNING_IDENTITY }}",
            "--bundles app",
            "RETE_IOS_REQUIRE_SIGNING: \"1\"",
            "ios/scripts/build-ipa.sh",
            asset_prefix + "macos-${{ matrix.arch }}.dmg",
            asset_prefix + "ios.ipa",
        ]
        for fragment in required:
            self.assertIn(fragment, workflow, fragment)
        self.assertNotIn("ios-unsigned.ipa", workflow)
        self.assertNotIn("not notarized", workflow)
        self.assertNotIn("no real signature", workflow)
        self.assertNotRegex(workflow, r"\|\|\s*secrets\.")

    def test_macos_sign_script_orders_nested_signing_notary_and_verification(self) -> None:
        script = read("scripts/signing/macos-sign-notarize.sh")
        nested = script.index("Signing nested code")
        app_sign = script.index("--entitlements \"$ENTITLEMENTS\" \"${KC_ARGS")
        notary_app = script.index("submit_for_notarization \"$WORK_DIR/app.zip\"")
        dmg_create = script.index("hdiutil create")
        dmg_sign = script.index("codesign --force --sign \"$IDENTITY\" --timestamp")
        notary_dmg = script.index("submit_for_notarization \"$DMG\"")
        final_verify = script.rindex("verify_macos_bundle.py")
        self.assertLess(nested, app_sign)
        self.assertLess(app_sign, notary_app)
        self.assertLess(notary_app, dmg_create)
        self.assertLess(dmg_create, dmg_sign)
        self.assertLess(dmg_sign, notary_dmg)
        self.assertLess(notary_dmg, final_verify)
        for fragment in [
            "--options runtime",
            "--timestamp",
            "xcrun stapler staple",
            "xcrun stapler validate",
            "xcrun notarytool submit",
            "xcrun notarytool log",
            "verify_macos_bundle.py",
            "RETE_NOTARY_KEY_P8_BASE64",
            "RETE_NOTARY_APPLE_ID",
        ]:
            self.assertIn(fragment, script, fragment)

    def test_macos_verifier_runs_required_checks(self) -> None:
        verifier = read("scripts/signing/verify_macos_bundle.py")
        for fragment in [
            "codesign",
            "--verify",
            "--deep",
            "--strict",
            "spctl",
            "--assess",
            "--type",
            "execute",
            "stapler",
            "validate",
            "Hardened Runtime",
            "entitlement",
        ]:
            self.assertIn(fragment, verifier, fragment)

    def test_ios_project_and_scripts_wire_manual_signing_profiles(self) -> None:
        project = read("ios/project.yml")
        self.assertIn('PROVISIONING_PROFILE_SPECIFIER: "$(RETE_IOS_APP_PROFILE_SPECIFIER)"', project)
        self.assertIn(
            'PROVISIONING_PROFILE_SPECIFIER: "$(RETE_IOS_BROADCAST_PROFILE_SPECIFIER)"',
            project,
        )
        self.assertIn("group." + "app." + "rete.ios", project)
        build = read("ios/scripts/build-ipa.sh")
        for fragment in [
            "RETE_IOS_REQUIRE_SIGNING",
            "configure-signing.sh",
            "verify_signed_ipa.py",
            "CODE_SIGN_STYLE=Manual",
            "RETE_IOS_APP_PROFILE_SPECIFIER",
            "RETE_IOS_BROADCAST_PROFILE_SPECIFIER",
            "provisioningProfiles",
            "build/Rete.ipa",
        ]:
            self.assertIn(fragment, build, fragment)
        configure = read("ios/scripts/configure-signing.sh")
        for fragment in [
            "RETE_IOS_SIGNING_CERTIFICATE_BASE64",
            "RETE_IOS_PROVISIONING_PROFILE_APP_BASE64",
            "RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64",
            "security create-keychain",
            "security import",
            "security set-key-partition-list",
            "security cms -D -i",
            "provisioning_profile.py",
        ]:
            self.assertIn(fragment, configure, fragment)

    def test_ios_update_asset_name_is_canonical_without_unsigned_suffix(self) -> None:
        updater = read("ios/Rete/Core/Updater.swift")
        self.assertIn('static let assetSuffix = "ios.ipa"', updater)
        self.assertNotIn("ios-unsigned.ipa", updater)
        tests = read("ios/Tests/UpdateTests.swift")
        self.assertNotIn("ios-unsigned.ipa", tests)
        self.assertIn("Rete_1.2.3_full_ios.ipa", tests)
        notes = read(".github/workflows/release.yml")
        self.assertIn("Rete_" + "${v}_${RETE_PROFILE}_ios.ipa", notes)

    def test_docs_describe_signing_notarization_and_ios_signing(self) -> None:
        building = read("docs/building.md")
        for fragment in [
            "Developer ID Application",
            "notarytool",
            "stapler",
            "RETE_MACOS_SIGNING_IDENTITY",
            "RETE_MACOS_CERTIFICATE_BASE64",
            "RETE_NOTARY_KEY_P8_BASE64",
            "Hardened Runtime",
            "nested",
            "expiry",
            "RETE_IOS_REQUIRE_SIGNING",
        ]:
            self.assertIn(fragment, building, fragment)
        ios = read("docs/ios.md")
        for fragment in [
            "RETE_IOS_TEAM_ID",
            "RETE_IOS_SIGNING_IDENTITY",
            "RETE_IOS_PROVISIONING_PROFILE_APP_BASE64",
            "RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64",
            "RETE_IOS_EXPORT_METHOD",
            "group.<bundle-id>",
            "verify_signed_ipa.py",
            "ios.ipa",
        ]:
            self.assertIn(fragment, ios, fragment)


class ShellScriptBehaviorTests(unittest.TestCase):
    def run_script(self, relative: str, args: list[str], env: dict[str, str] | None = None):
        clean_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": os.environ.get("HOME", "/tmp"),
            "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
        }
        if env:
            clean_env.update(env)
        return subprocess.run(
            ["bash", str(ROOT / relative), *args],
            capture_output=True,
            text=True,
            env=clean_env,
            cwd=ROOT,
        )

    def test_all_shell_scripts_parse(self) -> None:
        for relative in [
            "scripts/signing/macos-keychain.sh",
            "scripts/signing/macos-sign-notarize.sh",
            "ios/scripts/build-ipa.sh",
            "ios/scripts/configure-signing.sh",
            "ios/scripts/build-rust.sh",
            "ios/scripts/sim-run.sh",
        ]:
            result = subprocess.run(
                ["bash", "-n", str(ROOT / relative)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, f"{relative}: {result.stderr}")

    def test_macos_keychain_fails_closed_without_credentials(self) -> None:
        result = self.run_script("scripts/signing/macos-keychain.sh", [])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("RETE_MACOS_CERTIFICATE_BASE64 is required", result.stderr)

    def test_macos_sign_notarize_rejects_adhoc_identity(self) -> None:
        result = self.run_script(
            "scripts/signing/macos-sign-notarize.sh",
            ["--app", "/nonexistent/Rete.app", "--dmg", "/tmp/Rete.dmg", "--identity", "-", "--skip-notarize"],
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ad-hoc identity", result.stderr)

    def test_macos_sign_notarize_fails_without_notary_credentials(self) -> None:
        result = self.run_script(
            "scripts/signing/macos-sign-notarize.sh",
            [
                "--app",
                "/nonexistent/Rete.app",
                "--dmg",
                "/tmp/Rete.dmg",
                "--identity",
                "Developer ID Application: Example Corp (TEAM123456)",
            ],
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("notary credentials are missing", result.stderr)
        self.assertNotIn("Rete.app not found", result.stderr)

    def test_ios_configure_signing_requires_team_and_identity(self) -> None:
        result = self.run_script("ios/scripts/configure-signing.sh", ["/tmp/rete-signing-unused.env"])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("TEAM_ID", result.stderr)
        self.assertFalse(Path("/tmp/rete-signing-unused.env").exists())


if __name__ == "__main__":
    sys.exit(unittest.main())
