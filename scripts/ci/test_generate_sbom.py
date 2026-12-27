import contextlib
import io
import json
from pathlib import Path
import shutil
import tempfile
import tomllib
import unittest

import generate_sbom as sbom


ROOT = Path(__file__).resolve().parents[2]


class PackageNoticeTest(unittest.TestCase):
    def test_windows_notice_diagnostics_on_strict_cp1252(self):
        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / "고지.html"
            options = ["--profile", "controller", "--platform", "windows"]
            output = io.TextIOWrapper(io.BytesIO(), encoding="cp1252", write_through=True)
            errors = io.TextIOWrapper(io.BytesIO(), encoding="cp1252", write_through=True)
            with output, errors, contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
                self.assertEqual(sbom.main(options + ["--notices-out", str(report)]), 0)
                self.assertEqual(sbom.main(options + ["--validate-notices", str(report)]), 0)
                report.write_bytes(b"invalid")
                self.assertEqual(sbom.main(options + ["--validate-notices", str(report)]), 1)
                self.assertEqual(output.buffer.getvalue().decode("ascii").count("OK:"), 2)
                self.assertIn(b"FAIL:", errors.buffer.getvalue())

    def test_full_and_controller_use_distinct_units_for_same_platform(self):
        full = sbom.package_notices(ROOT, "full", "linux")
        controller = sbom.package_notices(ROOT, "controller", "linux")

        self.assertIn("<li>terminal · Host".encode(), full)
        self.assertNotIn("<li>terminal · Host".encode(), controller)
        self.assertIn("<li>terminal · Controller".encode(), full)
        self.assertIn("<li>terminal · Controller".encode(), controller)
        self.assertIn(b"<code>client/src-tauri/licenses/libaom.txt</code>", controller)
        packages = tomllib.loads((ROOT / "client/src-tauri/Cargo.lock").read_text(encoding="utf-8"))["package"]
        locked, = [item["version"] for item in packages if item["name"] == "libaom-sys"]
        upstream = locked.split("+libaom.")[1]
        self.assertIn(f"<h3>libaom · {upstream}</h3>".encode(), controller)
        self.assertNotIn(b"<h3>MttVDD", controller)

    def test_windows_keeps_installer_notices_in_both_profiles(self):
        inf = (ROOT / "client/src-tauri/windows/vdd/MttVDD.inf").read_text(encoding="utf-16")
        driver_line = next(line for line in inf.splitlines() if line.lstrip().startswith("DriverVer"))
        driver_version = driver_line.split(";", 1)[0].split(",", 1)[1].strip()
        for profile in ("full", "controller"):
            with self.subTest(profile=profile):
                report = sbom.package_notices(ROOT, profile, "windows")
                self.assertIn(f"<h3>MttVDD · {driver_version}</h3>".encode(), report)
                for name in (b"ConPTY", b"usbip-win2"):
                    self.assertIn(b"<h3>" + name, report)

    def test_missing_required_notice_fails_generation_and_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for rel in (
                sbom.BUILD_IDENTITY, sbom.PROFILE_MATRIX, sbom.MODULE_MANIFESTS, sbom.OPUS_NOTICE,
                "client/src-tauri/Cargo.toml", "client/src-tauri/Cargo.lock",
                "client/package-lock.json", "LICENSE", "crates/rete-dock/Cargo.toml",
                "crates/rete-dock/LICENSE", "client/src-tauri/licenses/libaom.txt",
            ):
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / rel, target)
            report = root / sbom.NOTICE_FILENAME
            options = ["--root", directory, "--profile", "controller", "--platform", "linux"]
            self.assertEqual(sbom.main(options + ["--notices-out", str(report)]), 0)
            self.assertEqual(sbom.main(options + ["--validate-notices", str(report)]), 0)

            (root / "client/src-tauri/licenses/libaom.txt").unlink()
            new_report = root / "new.html"
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(sbom.main(options + ["--notices-out", str(new_report)]), 1)
                self.assertEqual(sbom.main(options + ["--validate-notices", str(report)]), 1)
            self.assertIn("필수 고지 파일 누락: client/src-tauri/licenses/libaom.txt", errors.getvalue())
            self.assertFalse(new_report.exists())

    def test_frontend_validation_rejects_wrong_profile_and_missing_packaged_notice(self):
        with tempfile.TemporaryDirectory() as directory:
            dist = Path(directory)
            report = dist / sbom.NOTICE_FILENAME
            report.write_bytes(sbom.package_notices(ROOT, "controller", "linux"))
            opus = dist / Path(sbom.OPUS_NOTICE).name
            shutil.copyfile(ROOT / sbom.OPUS_NOTICE, opus)
            chunks = dist / "module-chunks.json"
            options = [
                "--profile", "controller", "--platform", "linux",
                "--validate-notices", str(report), "--frontend-dist", directory,
            ]

            chunks.write_text(json.dumps({"profile": "full", "pilotFeatures": []}))
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(sbom.main(options), 1)
            self.assertIn("프런트엔드 빌드 프로필", errors.getvalue())

            chunks.write_text(json.dumps({"profile": "controller", "pilotFeatures": []}))
            self.assertEqual(sbom.main(options), 0)
            opus.unlink()
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(sbom.main(options), 1)
            self.assertIn(opus.name, errors.getvalue())


if __name__ == "__main__":
    unittest.main()
