import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest

from generate_sbom import package_notices


ROOT = Path(__file__).resolve().parents[2]
VERSION = tomllib.loads(
    (ROOT / "client/src-tauri/Cargo.toml").read_text(encoding="utf-8")
)["package"]["version"]
TARGETS = (
    ("windows-x64-setup.exe", "windows"),
    ("linux-x64.deb", "linux"),
    ("linux-arm64.deb", "linux"),
    ("macos-x64.dmg", "macos"),
    ("macos-arm64.dmg", "macos"),
)


def base_asset_name(profile, target, version=VERSION):
    return f"Rete_{version}_{profile}_{target}"


class CheckReleaseNoticesTest(unittest.TestCase):
    def setUp(self):
        self.workspace = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.dist = self.workspace / "dist"
        self.dist.mkdir()

    def write_release(self, profile, brand_config=None):
        names = {}
        notices = {}
        for target, platform in TARGETS:
            if brand_config is None:
                name = base_asset_name(profile, target)
            else:
                result = subprocess.run(
                    [
                        "node", ".github/scripts/white-label-release.mjs", "asset-name",
                        "--config", str(brand_config), "--version", VERSION,
                        "--target", target,
                    ],
                    cwd=ROOT,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                name = result.stdout.strip()
            if platform not in notices:
                notices[platform] = package_notices(ROOT, profile, platform)
            desktop = self.dist / name
            notice = self.dist / f"{name}.notices.html"
            desktop.write_bytes(b"synthetic desktop package")
            notice.write_bytes(notices[platform])
            names[target] = desktop, notice
        return names

    def check_release(self, profile="full", brand_config=None, *, accepted):
        command = [
            sys.executable, "scripts/ci/check_release_notices.py",
            "--dist", str(self.dist), "--profile", profile, "--version", VERSION,
        ]
        if brand_config is not None:
            command.extend(("--brand-config", str(brand_config)))
        result = subprocess.run(
            command,
            cwd=ROOT,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            capture_output=True,
            text=True,
            timeout=30,
        )
        output = result.stdout + result.stderr
        if accepted:
            self.assertEqual(result.returncode, 0, output)
        else:
            self.assertGreater(result.returncode, 0, output)
            self.assertTrue(output.strip(), "Rejection must include a diagnostic")
            self.assertNotIn("Traceback (most recent call last)", output)
            self.assertNotIn("can't open file", output)

    def write_brand_config(self, brand):
        config = self.workspace / f"{brand}.json"
        config.write_text(
            json.dumps({
                "schema_version": 1,
                "brand_id": brand,
                "profile": "controller",
                "update_channel": f"stable-{brand}-controller",
                "update_asset_name": "client_{brand}.{profile}_{version}-{target}",
            }),
            encoding="utf-8",
        )
        return config

    def test_all_profiles_accept_complete_releases_with_unrelated_assets(self):
        for profile in ("full", "controller", "agent"):
            with self.subTest(profile=profile):
                self.dist = self.workspace / profile
                self.dist.mkdir()
                self.write_release(profile)
                for name in (
                    f"Rete_{VERSION}_{profile}_android.apk",
                    f"Rete_{VERSION}_{profile}_ios.ipa",
                    f"rete-server_{VERSION}_linux-arm64.tar.gz",
                    f"rete-server_{VERSION}_windows-x64.zip",
                ):
                    (self.dist / name).write_bytes(b"unrelated release asset")
                self.check_release(profile, accepted=True)

    def test_missing_desktop_or_notice_is_rejected(self):
        desktop, notice = self.write_release("full")["windows-x64-setup.exe"]
        for path in (desktop, notice):
            with self.subTest(path=path.name):
                original = path.read_bytes()
                path.unlink()
                self.check_release(accepted=False)
                path.write_bytes(original)

    def test_empty_desktop_is_rejected(self):
        desktop, _ = self.write_release("full")["linux-arm64.deb"]
        desktop.write_bytes(b"")
        self.check_release(accepted=False)

    def test_corrupt_or_swapped_notice_is_rejected(self):
        release = self.write_release("full")
        _, linux_notice = release["linux-x64.deb"]
        _, macos_notice = release["macos-x64.dmg"]
        for case, replacement in (
            ("corrupt", linux_notice.read_bytes() + b"\nmodified"),
            ("wrong-platform", macos_notice.read_bytes()),
            ("wrong-profile", package_notices(ROOT, "controller", "linux")),
        ):
            with self.subTest(case=case):
                linux_notice.write_bytes(replacement)
                self.check_release(accepted=False)

    def test_symlinks_to_valid_desktop_or_notice_are_rejected(self):
        desktop, notice = self.write_release("full")["macos-arm64.dmg"]
        for path in (desktop, notice):
            with self.subTest(path=path.name):
                original = self.workspace / path.name
                path.rename(original)
                path.symlink_to(original)
                self.check_release(accepted=False)
                path.unlink()
                original.rename(path)

    def test_unexpected_desktop_or_notice_is_rejected(self):
        self.write_release("full")
        for name, content in (
            (base_asset_name("full", "linux-x64.deb", "1.2.2"), b"stale desktop"),
            (
                f"{base_asset_name('controller', 'linux-x64.deb')}.notices.html",
                package_notices(ROOT, "controller", "linux"),
            ),
        ):
            with self.subTest(name=name):
                unexpected = self.dist / name
                unexpected.write_bytes(content)
                self.check_release(accepted=False)
                unexpected.unlink()

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the release helper")
    def test_white_label_helper_names_are_accepted_only_for_matching_brand(self):
        brand_config = self.write_brand_config("example")
        wrong_brand_config = self.write_brand_config("other")
        self.write_release("controller", brand_config)
        self.check_release("controller", brand_config, accepted=True)
        self.check_release("controller", wrong_brand_config, accepted=False)
        self.check_release("controller", accepted=False)


if __name__ == "__main__":
    unittest.main()
