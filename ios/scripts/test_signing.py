#!/usr/bin/env python3
"""Unit tests for iOS signing helpers (provisioning_profile.py, verify_signed_ipa.py)."""
from __future__ import annotations

import datetime
import sys
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import provisioning_profile as profiles  # noqa: E402
import verify_signed_ipa as ipa_verifier  # noqa: E402

TEAM = "TEAM123456"
APP_BUNDLE = "app.rete.ios"
BROADCAST_BUNDLE = "app.rete.ios.broadcast"
APP_GROUP = "group.app.rete.ios"


def make_profile(bundle_id: str, **overrides) -> dict:
    future = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=30)
    profile = {
        "UUID": "11111111-2222-3333-4444-555555555555",
        "Name": "Rete Release",
        "TeamIdentifier": [TEAM],
        "ExpirationDate": future,
        "Entitlements": {
            "application-identifier": f"{TEAM}.{bundle_id}",
            "com.apple.developer.team-identifier": TEAM,
            "com.apple.security.application-groups": [APP_GROUP],
        },
    }
    profile.update(overrides)
    return profile


class ProvisioningProfileTests(unittest.TestCase):
    def test_valid_app_and_broadcast_profiles(self) -> None:
        app = profiles.validate_profile(
            make_profile(APP_BUNDLE),
            bundle_id=APP_BUNDLE,
            team_id=TEAM,
            app_group=APP_GROUP,
            kind="app",
        )
        self.assertEqual(app["uuid"], "11111111-2222-3333-4444-555555555555")
        broadcast = profiles.validate_profile(
            make_profile(BROADCAST_BUNDLE),
            bundle_id=BROADCAST_BUNDLE,
            team_id=TEAM,
            app_group=APP_GROUP,
            kind="broadcast",
        )
        self.assertEqual(broadcast["name"], "Rete Release")

    def test_rejects_wrong_bundle_team_group_and_missing_app_group(self) -> None:
        with self.assertRaisesRegex(profiles.ProfileError, "application-identifier"):
            profiles.validate_profile(
                make_profile(APP_BUNDLE),
                bundle_id=BROADCAST_BUNDLE,
                team_id=TEAM,
                app_group=APP_GROUP,
            )
        with self.assertRaisesRegex(profiles.ProfileError, "TeamIdentifier"):
            profiles.validate_profile(
                make_profile(APP_BUNDLE),
                bundle_id=APP_BUNDLE,
                team_id="OTHERTEAM",
                app_group=APP_GROUP,
            )
        no_group = make_profile(APP_BUNDLE)
        del no_group["Entitlements"]["com.apple.security.application-groups"]
        with self.assertRaisesRegex(profiles.ProfileError, "application-groups"):
            profiles.validate_profile(
                no_group,
                bundle_id=APP_BUNDLE,
                team_id=TEAM,
                app_group=APP_GROUP,
            )
        wrong_group = make_profile(APP_BUNDLE)
        wrong_group["Entitlements"]["com.apple.security.application-groups"] = ["group.other"]
        with self.assertRaisesRegex(profiles.ProfileError, "application-groups"):
            profiles.validate_profile(
                wrong_group,
                bundle_id=APP_BUNDLE,
                team_id=TEAM,
                app_group=APP_GROUP,
            )

    def test_rejects_expired_profile_and_respects_min_valid_days(self) -> None:
        expired = make_profile(APP_BUNDLE)
        expired["ExpirationDate"] = datetime.datetime.now(
            datetime.timezone.utc
        ) - datetime.timedelta(days=1)
        with self.assertRaisesRegex(profiles.ProfileError, "expired"):
            profiles.validate_profile(
                expired,
                bundle_id=APP_BUNDLE,
                team_id=TEAM,
                app_group=APP_GROUP,
            )
        soon = make_profile(APP_BUNDLE)
        soon["ExpirationDate"] = datetime.datetime.now(
            datetime.timezone.utc
        ) + datetime.timedelta(hours=12)
        with self.assertRaisesRegex(profiles.ProfileError, "expired"):
            profiles.validate_profile(
                soon,
                bundle_id=APP_BUNDLE,
                team_id=TEAM,
                app_group=APP_GROUP,
                min_valid_days=1,
            )

    def test_rejects_missing_uuid_and_wrong_entitlement_team(self) -> None:
        no_uuid = make_profile(APP_BUNDLE, UUID="")
        with self.assertRaisesRegex(profiles.ProfileError, "UUID"):
            profiles.validate_profile(
                no_uuid,
                bundle_id=APP_BUNDLE,
                team_id=TEAM,
                app_group=APP_GROUP,
            )
        wrong_team = make_profile(APP_BUNDLE)
        wrong_team["Entitlements"]["com.apple.developer.team-identifier"] = "OTHERTEAM"
        with self.assertRaisesRegex(profiles.ProfileError, "team-identifier"):
            profiles.validate_profile(
                wrong_team,
                bundle_id=APP_BUNDLE,
                team_id=TEAM,
                app_group=APP_GROUP,
            )


class SignedIpaVerifierTests(unittest.TestCase):
    SIGNING_OUTPUT = """\
Identifier=app.rete.ios
Authority=Apple Distribution: Example Corp (TEAM123456)
Authority=Apple Worldwide Developer Relations Certification Authority
Authority=Apple Root CA
TeamIdentifier=TEAM123456
"""

    def test_accepts_distribution_or_development_identity_for_team(self) -> None:
        self.assertEqual(
            ipa_verifier.check_codesign_identity(
                self.SIGNING_OUTPUT,
                team_id=TEAM,
                signing_identity="Apple Distribution: Example Corp (TEAM123456)",
            ),
            [],
        )
        self.assertEqual(
            ipa_verifier.check_codesign_identity(self.SIGNING_OUTPUT, team_id=TEAM),
            [],
        )
        development = self.SIGNING_OUTPUT.replace("Apple Distribution", "Apple Development")
        self.assertEqual(
            ipa_verifier.check_codesign_identity(development, team_id=TEAM),
            [],
        )

    def test_rejects_wrong_team_adhoc_and_mismatched_identity(self) -> None:
        errors = ipa_verifier.check_codesign_identity(
            self.SIGNING_OUTPUT, team_id="OTHERTEAM"
        )
        self.assertTrue(any("TeamIdentifier" in error for error in errors))

        adhoc = "Signature=adhoc\nTeamIdentifier=not set\n"
        errors = ipa_verifier.check_codesign_identity(adhoc, team_id=TEAM)
        self.assertTrue(any("TeamIdentifier" in error for error in errors))
        self.assertTrue(any("ad-hoc" in error for error in errors))
        self.assertTrue(any("no Apple signing authority" in error for error in errors))

        errors = ipa_verifier.check_codesign_identity(
            self.SIGNING_OUTPUT,
            team_id=TEAM,
            signing_identity="Apple Distribution: Other Corp (TEAM123456)",
        )
        self.assertTrue(any("signing identity" in error for error in errors))

    def test_signed_entitlements_check_application_id_team_and_app_group(self) -> None:
        entitlements = {
            "application-identifier": f"{TEAM}.{APP_BUNDLE}",
            "com.apple.developer.team-identifier": TEAM,
            "com.apple.security.application-groups": [APP_GROUP],
        }
        self.assertEqual(
            ipa_verifier.check_signed_entitlements(
                entitlements,
                team_id=TEAM,
                bundle_id=APP_BUNDLE,
                app_group=APP_GROUP,
            ),
            [],
        )
        wrong_app = {**entitlements, "application-identifier": f"{TEAM}.app.other"}
        errors = ipa_verifier.check_signed_entitlements(
            wrong_app, team_id=TEAM, bundle_id=APP_BUNDLE, app_group=APP_GROUP
        )
        self.assertTrue(any("application-identifier" in error for error in errors))
        no_group = {
            **entitlements,
            "com.apple.security.application-groups": ["group.other"],
        }
        errors = ipa_verifier.check_signed_entitlements(
            no_group, team_id=TEAM, bundle_id=APP_BUNDLE, app_group=APP_GROUP
        )
        self.assertTrue(any("application-groups" in error for error in errors))
        wrong_team = {**entitlements, "com.apple.developer.team-identifier": "OTHERTEAM"}
        errors = ipa_verifier.check_signed_entitlements(
            wrong_team, team_id=TEAM, bundle_id=APP_BUNDLE, app_group=APP_GROUP
        )
        self.assertTrue(any("team-identifier" in error for error in errors))


if __name__ == "__main__":
    unittest.main()
