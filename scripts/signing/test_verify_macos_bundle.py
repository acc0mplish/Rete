#!/usr/bin/env python3
"""Unit tests for scripts/signing/verify_macos_bundle.py helpers."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import verify_macos_bundle as verifier  # noqa: E402

DEV_ID = "Developer ID Application: Example Corp (TEAM123456)"

SIGNED_OUTPUT = (
    "Executable=/tmp/Rete.app/Contents/MacOS/rete\n"
    "Identifier=app."
    "rete.client\n"
    "Format=app bundle with Mach-O thin (arm64)\n"
    "CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=10+5 location=embedded\n"
    "Authority=Developer ID Application: Example Corp (TEAM123456)\n"
    "Authority=Developer ID Certification Authority\n"
    "Authority=Apple Root CA\n"
    "TeamIdentifier=TEAM123456\n"
    "Timestamp=Dec 27, 2026 at 10:00:00\n"
)


class VerifyMacosBundleTests(unittest.TestCase):
    def test_parse_and_accept_developer_id_runtime_signature(self) -> None:
        info = verifier.parse_signing_info(SIGNED_OUTPUT)
        self.assertEqual(info["authorities"][0], DEV_ID)
        self.assertEqual(info["team_identifier"], "TEAM123456")
        self.assertIn("runtime", info["flag_names"])
        self.assertFalse(info["adhoc"])
        self.assertEqual(verifier.check_signing_info(info, DEV_ID), [])

    def test_rejects_adhoc_missing_runtime_and_wrong_identity(self) -> None:
        adhoc = verifier.parse_signing_info(
            "CodeDirectory v=20500 size=10 flags=0x10002(adhoc,runtime)\n"
            "Signature=adhoc\nTeamIdentifier=not set\n"
        )
        errors = verifier.check_signing_info(adhoc, DEV_ID)
        self.assertTrue(any("ad-hoc" in error for error in errors))
        self.assertTrue(any("not found" in error for error in errors))

        no_runtime = verifier.parse_signing_info(
            SIGNED_OUTPUT.replace("0x10000(runtime)", "0x0(none)")
        )
        errors = verifier.check_signing_info(no_runtime, DEV_ID)
        self.assertTrue(any("Hardened Runtime" in error for error in errors))

        wrong_identity = verifier.parse_signing_info(SIGNED_OUTPUT)
        errors = verifier.check_signing_info(
            wrong_identity, "Developer ID Application: Other Corp (TEAM999999)"
        )
        self.assertTrue(any("not found" in error for error in errors))

        development = verifier.parse_signing_info(
            SIGNED_OUTPUT.replace(
                "Authority=Developer ID Application: Example Corp (TEAM123456)",
                "Authority=Apple Development: Example Corp (TEAM123456)",
            )
        )
        errors = verifier.check_signing_info(development, "")
        self.assertTrue(any("Developer ID Application" in error for error in errors))

    def test_entitlements_must_preserve_expected_keys_and_values(self) -> None:
        expected = {
            "com.apple.security.device.audio-input": True,
            "com.apple.security.device.camera": True,
            "com.apple.security.automation.apple-events": True,
        }
        actual = dict(expected)
        self.assertEqual(verifier.check_entitlements(expected, actual), [])

        missing = dict(actual)
        del missing["com.apple.security.device.camera"]
        errors = verifier.check_entitlements(expected, missing)
        self.assertTrue(any("device.camera" in error for error in errors))

        changed = {**actual, "com.apple.security.device.audio-input": False}
        errors = verifier.check_entitlements(expected, changed)
        self.assertTrue(any("mismatch" in error for error in errors))

    def test_checked_in_entitlements_include_required_keys(self) -> None:
        expected = verifier.load_expected_entitlements(
            Path(__file__).resolve().parents[2] / "client/src-tauri/Entitlements.plist"
        )
        self.assertTrue(expected["com.apple.security.device.audio-input"])
        self.assertTrue(expected["com.apple.security.device.camera"])
        self.assertTrue(expected["com.apple.security.automation.apple-events"])


if __name__ == "__main__":
    unittest.main()
