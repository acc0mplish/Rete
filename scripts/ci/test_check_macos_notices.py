from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from generate_sbom import NOTICE_FILENAME, package_notices


ROOT = Path(__file__).resolve().parents[2]
CHECKER = Path(__file__).with_name("check_macos_notices.py").resolve()


class CheckMacOSNoticesTest(unittest.TestCase):
    def setUp(self):
        self.workspace = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.bundle_dir = self.workspace / "macos"

    def write_app(self, name="Rete.app", profile="full"):
        notice = self.bundle_dir / name / "Contents" / "Resources" / NOTICE_FILENAME
        notice.parent.mkdir(parents=True)
        notice.write_bytes(package_notices(ROOT, profile, "macos"))
        return notice

    def check_bundle(self, profile="full", *, accepted):
        result = subprocess.run(
            [
                sys.executable, "-B", str(CHECKER),
                "--bundle-dir", str(self.bundle_dir), "--profile", profile,
            ],
            cwd=self.workspace,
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
        return output

    def test_accepts_default_app(self):
        self.write_app()
        self.check_bundle(accepted=True)

    def test_accepts_brand_name_with_spaces(self):
        self.write_app("Example Remote Desktop.app", profile="controller")
        self.check_bundle("controller", accepted=True)

    def test_rejects_notice_for_another_profile(self):
        notice = self.write_app(profile="agent")
        self.assertNotEqual(notice.read_bytes(), package_notices(ROOT, "full", "macos"))
        self.check_bundle("agent", accepted=True)
        self.check_bundle(accepted=False)

    def test_rejects_tampering_even_at_same_size_without_printing_body(self):
        notice = self.write_app()
        original = notice.read_bytes()
        marker = b"W4_NOTICES_TAMPER_MARKER"
        for replacement in (marker + original[len(marker):], original + marker):
            with self.subTest(size=len(replacement)):
                notice.write_bytes(replacement)
                output = self.check_bundle(accepted=False)
                self.assertNotIn(marker.decode("ascii"), output)

    def test_rejects_missing_notice(self):
        self.write_app().unlink()
        self.check_bundle(accepted=False)

    def test_rejects_multiple_apps(self):
        self.write_app()
        self.write_app("Example Remote Desktop.app")
        self.check_bundle(accepted=False)

    def test_rejects_symlinks_at_every_bundle_path(self):
        notice = self.write_app()
        for path in (self.bundle_dir, *reversed(notice.parents[:3]), notice):
            with self.subTest(path=path.name):
                target = self.workspace / "original"
                path.rename(target)
                path.symlink_to(target, target_is_directory=target.is_dir())
                try:
                    self.check_bundle(accepted=False)
                finally:
                    path.unlink()
                    target.rename(path)


if __name__ == "__main__":
    unittest.main()
