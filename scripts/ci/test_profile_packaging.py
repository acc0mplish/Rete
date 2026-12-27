#!/usr/bin/env python3
"""Tests for M2-08 profile packaging, manifest verification, and lifecycle checks.

Run:
  python3 scripts/ci/test_profile_packaging.py
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
HARNESS_SCRIPTS = REPO_ROOT / "crates" / "rete-module" / "scripts"
for path in (SCRIPT_DIR, HARNESS_SCRIPTS):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import m0_17_harness as H  # noqa: E402
import profile_packaging as P  # noqa: E402
import test_m0_17_harness as fixtures  # noqa: E402


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")


def repo_inputs():
    repo = H.repo_root()
    oracle = H.load_oracle(H.default_oracle())
    manifests = H.load_manifests(H.default_manifests())
    return repo, oracle, manifests


def package_fixture_cell(
    root: Path,
    oracle: dict,
    manifests: dict[str, dict],
    cell: dict,
    base_dir: Path,
    packages_root: Path,
    *,
    binary_bytes: bytes = b"\x7fPKG fixture binary payload",
    seed_units: list[list[str]] | None = None,
    bundle: dict | None = None,
) -> dict:
    out_dir = base_dir / cell["id"]
    out_dir.mkdir(parents=True, exist_ok=True)
    seed = {"units": cell["expected_units"] if seed_units is None else seed_units}
    write_json(out_dir / "seed.json", seed)
    if cell["group"] == "build":
        if bundle is None:
            bundle = fixtures.build_bundle(cell, manifests)
        write_json(out_dir / "bundle.json", bundle)
        dist = out_dir / "dist"
        dist.mkdir()
        (dist / "assets.js").write_text("export const packaged = true;\n", encoding="utf-8")
        (dist / "module-chunks.json").write_text('{"files":["assets.js"]}\n', encoding="utf-8")
        binary = out_dir / ("app.exe" if "windows" in cell["id"] else "app")
        binary.write_bytes(binary_bytes)
        return P.package_cell(
            root,
            cell["id"],
            mode="build",
            out_dir=out_dir,
            seed_json=out_dir / "seed.json",
            bundle=out_dir / "bundle.json",
            frontend_dist=dist,
            binary=binary,
            packages_root=packages_root,
        )
    return P.package_cell(
        root,
        cell["id"],
        mode="seed-only",
        out_dir=out_dir,
        seed_json=out_dir / "seed.json",
        packages_root=packages_root,
    )


class ContractTests(unittest.TestCase):
    def test_packaging_contract_passes(self) -> None:
        problems, info = P.validate_contract(REPO_ROOT)
        self.assertEqual(problems, [])
        self.assertEqual(info["cells"], 19)
        self.assertEqual(info["gate_cells"], 12)
        self.assertEqual(info["deferred_cells"], 7)
        self.assertEqual(info["stage"], "M2")

    def test_contract_cli_passes(self) -> None:
        result = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "profile_packaging.py"),
                "--root",
                str(REPO_ROOT),
                "--validate-contract",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK: profile packaging contract", result.stdout)
        self.assertIn("stage=M2", result.stdout)

    def test_m2_stage_and_gate_sync(self) -> None:
        result = subprocess.run(
            [
                sys.executable,
                str(HARNESS_SCRIPTS / "generate_profile_matrix.py"),
                "--check",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("12 gate, 7 deferred", result.stdout)
        rust = (REPO_ROOT / "crates/rete-module/src/profile.rs").read_text(encoding="utf-8")
        self.assertIn("pub const CURRENT_STAGE: Stage = Stage(2);", rust)
        self.assertIn("pub const GATE_CELL_COUNT: usize = 12;", rust)
        self.assertIn("pub const DEFERRED_CELL_COUNT: usize = 7;", rust)


class PackagingFixtureTests(unittest.TestCase):
    def build_all_cells(self, base_dir: Path, packages_root: Path) -> tuple[Path, dict]:
        root, oracle, manifests = repo_inputs()
        cells_root = base_dir / "cells"
        for cell in oracle["cells"]:
            package_fixture_cell(
                root, oracle, manifests, cell, cells_root, packages_root
            )
        return cells_root, oracle

    def test_all_19_cells_package_verify_and_do_not_overwrite(self) -> None:
        root, oracle, _manifests = repo_inputs()
        identity = P.identity_snapshot(root)
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            packages_root = base / "packages"
            cells_root, _ = self.build_all_cells(base, packages_root)
            problems = P.verify_artifacts(root, cells_root)
            self.assertEqual(problems, [])

            names: dict[str, set[str]] = {}
            for cell in oracle["cells"]:
                manifest = json.loads(
                    (cells_root / cell["id"] / P.MANIFEST_NAME).read_text(encoding="utf-8")
                )
                self.assertEqual(manifest["profile"], cell["profile"])
                self.assertEqual(manifest["platforms"], cell["platforms"])
                self.assertEqual(manifest["seed"]["units"], cell["expected_units"])
                self.assertEqual(manifest["identifier_source"]["sha256"], identity["sha256"])
                self.assertIn("status", manifest["signing"])
                self.assertIn("status", manifest["notarization"])
                if cell["group"] == "build":
                    self.assertEqual(manifest["package"]["mode"], "build")
                    self.assertTrue(manifest["included"]["binary"]["path"].startswith("payload/"))
                    self.assertGreater(manifest["artifact_inspection"]["binary_bytes"], 0)
                    self.assertEqual(manifest["signing"]["status"], "unsigned")
                    names.setdefault(cell["profile"], set()).add(
                        manifest["package"]["asset_name"]
                    )
                else:
                    self.assertEqual(manifest["package"]["mode"], "seed-only")
                    self.assertIsNone(manifest["package"]["stage_path"])
                    self.assertEqual(manifest["included"]["binary"], None)
            for platform_cells in (
                ("full-windows", "controller-windows", "agent-windows"),
                ("full-macos", "controller-macos", "agent-macos"),
                ("full-linux", "controller-linux", "agent-linux"),
            ):
                asset_names = []
                for cell_id in platform_cells:
                    manifest = json.loads(
                        (cells_root / cell_id / P.MANIFEST_NAME).read_text(encoding="utf-8")
                    )
                    asset_names.append(manifest["package"]["asset_name"])
                self.assertEqual(len(set(asset_names)), 3, asset_names)
            for profile, profile_names in names.items():
                self.assertTrue(any(f"_{profile}_" in name for name in profile_names))

            full_win = json.loads(
                (cells_root / "full-windows" / P.MANIFEST_NAME).read_text(encoding="utf-8")
            )
            controller_win = json.loads(
                (cells_root / "controller-windows" / P.MANIFEST_NAME).read_text(encoding="utf-8")
            )
            agent_win = json.loads(
                (cells_root / "agent-windows" / P.MANIFEST_NAME).read_text(encoding="utf-8")
            )
            self.assertTrue(full_win["included"]["services"])
            self.assertEqual(controller_win["included"]["services"], [])
            self.assertEqual(agent_win["included"]["services"], [])
            self.assertTrue(
                any(asset["name"] == "vdd" for asset in full_win["included"]["assets"])
            )
            self.assertEqual(controller_win["included"]["assets"], [])

            full_mac = json.loads(
                (cells_root / "full-macos" / P.MANIFEST_NAME).read_text(encoding="utf-8")
            )
            controller_mac = json.loads(
                (cells_root / "controller-macos" / P.MANIFEST_NAME).read_text(encoding="utf-8")
            )
            self.assertTrue(
                any(asset["name"] == "awdl-helper" for asset in full_mac["included"]["assets"])
            )
            self.assertEqual(controller_mac["included"]["assets"], [])

            # Verify package directories stay separate between profiles.
            full_stage = P.resolve_stage_dir(
                cells_root / "full-windows" / P.MANIFEST_NAME, full_win
            )
            controller_stage = P.resolve_stage_dir(
                cells_root / "controller-windows" / P.MANIFEST_NAME, controller_win
            )
            self.assertNotEqual(full_stage, controller_stage)
            self.assertTrue((full_stage / "packaging-manifest.json").exists())
            self.assertTrue((controller_stage / "packaging-manifest.json").exists())
            self.assertTrue((full_stage / "payload" / "bin" / "app.exe").exists())

    def test_cli_packages_and_verifies_single_build_cell(self) -> None:
        root, oracle, manifests = repo_inputs()
        cell = next(item for item in oracle["cells"] if item["id"] == "controller-macos")
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            out_dir = base / "cells" / cell["id"]
            out_dir.mkdir(parents=True)
            write_json(out_dir / "seed.json", {"units": cell["expected_units"]})
            write_json(out_dir / "bundle.json", fixtures.build_bundle(cell, manifests))
            dist = out_dir / "dist"
            dist.mkdir()
            (dist / "assets.js").write_text("export const ok = true;\n", encoding="utf-8")
            binary = out_dir / "app"
            binary.write_bytes(b"\x7fCLI fixture binary")
            result = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_DIR / "profile_packaging.py"),
                    "--root",
                    str(root),
                    "--cell",
                    cell["id"],
                    "--mode",
                    "build",
                    "--out-dir",
                    str(out_dir),
                    "--seed-json",
                    str(out_dir / "seed.json"),
                    "--bundle",
                    str(out_dir / "bundle.json"),
                    "--frontend-dist",
                    str(dist),
                    "--binary",
                    str(binary),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("OK: packaged controller-macos", result.stdout)
            verify = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_DIR / "profile_packaging.py"),
                    "--root",
                    str(root),
                    "--verify-artifacts",
                    "--cells-root",
                    str(base / "cells"),
                    "--cells",
                    cell["id"],
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(verify.returncode, 0, verify.stderr)
            self.assertIn("OK: profile packaging artifacts", verify.stdout)


class NegativeTests(unittest.TestCase):
    def test_seed_mismatch_and_missing_positive_evidence_fail(self) -> None:
        root, oracle, manifests = repo_inputs()
        cell = next(item for item in oracle["cells"] if item["id"] == "controller-macos")
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            bad_units = [unit for unit in cell["expected_units"]][1:]
            with self.assertRaises(P.PackagingError) as context:
                package_fixture_cell(
                    root, oracle, manifests, cell, base / "a", base / "packages",
                    seed_units=bad_units,
                )
            self.assertIn("seed differs from independent oracle", str(context.exception))

            dropped = set(map(tuple, cell["expected_units"][:1]))
            bundle = fixtures.build_bundle(cell, manifests, drop_units=dropped)
            with self.assertRaises(P.PackagingError) as context:
                package_fixture_cell(
                    root, oracle, manifests, cell, base / "b", base / "packages",
                    bundle=bundle,
                )
            self.assertIn("observed inclusion list", str(context.exception))

            with self.assertRaises(P.PackagingError) as context:
                package_fixture_cell(
                    root, oracle, manifests, cell, base / "c", base / "packages",
                    binary_bytes=b"",
                )
            self.assertIn("empty", str(context.exception))

    def test_excluded_artifact_leak_fails_inspection(self) -> None:
        root, oracle, manifests = repo_inputs()
        cell = next(item for item in oracle["cells"] if item["id"] == "test-no-terminal-macos")
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            bundle = fixtures.build_bundle(
                cell,
                manifests,
                extra_artifacts=[{"kind": "action", "name": "SetRemoteTerminal"}],
            )
            with self.assertRaises(P.PackagingError) as context:
                package_fixture_cell(
                    root, oracle, manifests, cell, base, base / "packages", bundle=bundle
                )
            self.assertIn("excluded artifact", str(context.exception))

    def test_controller_and_agent_gate_cells_fail_on_excluded_module_artifacts(self) -> None:
        _root, oracle, manifests = repo_inputs()
        full = next(item for item in oracle["cells"] if item["id"] == "full-macos")
        full_bundle = fixtures.build_bundle(full, manifests)
        for cell_id in ("controller-macos", "agent-macos"):
            cell = next(item for item in oracle["cells"] if item["id"] == cell_id)
            leaked = fixtures.build_bundle(
                cell,
                manifests,
                extra_artifacts=[{"kind": "action", "name": "SetPauseAwdl"}],
            )
            report = fixtures.run_with_bundles({
                "full-macos": full_bundle,
                cell_id: leaked,
            })
            result = fixtures.result_by_id(report, cell_id)
            self.assertTrue(result["blocking"], cell_id)
            self.assertEqual(result["criteria"]["4"]["status"], "fail", cell_id)
            self.assertEqual(result["verdict"], "fail", cell_id)
            self.assertTrue(
                any(
                    violation.get("type") == "excluded_artifact"
                    and "system.awdl" in violation.get("owners", [])
                    for violation in result["criterion_4"]["violations"]
                ),
                result["criterion_4"]["violations"],
            )

    def test_controller_store_permission_extra_fails_gate(self) -> None:
        root, oracle, manifests = repo_inputs()
        cell = next(item for item in oracle["cells"] if item["id"] == "controller-macos")
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            bundle = fixtures.build_bundle(
                cell, manifests, extra_permissions={"ScreenCapture"}
            )
            with self.assertRaises(P.PackagingError) as context:
                package_fixture_cell(
                    root, oracle, manifests, cell, base, base / "packages", bundle=bundle
                )
            self.assertIn("store_permission_extra", str(context.exception))

    def test_tampered_manifest_negative_cases_fail_verification(self) -> None:
        root, oracle, manifests = repo_inputs()
        cell = next(item for item in oracle["cells"] if item["id"] == "controller-macos")
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            cells_root = base / "cells"
            package_fixture_cell(root, oracle, manifests, cell, cells_root, base / "packages")
            manifest_path = cells_root / cell["id"] / P.MANIFEST_NAME

            def verify_with(mutator) -> list[str]:
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                mutator(manifest)
                write_json(manifest_path, manifest)
                try:
                    return P.verify_artifacts(root, cells_root, [cell["id"]])
                finally:
                    original = P.package_cell(
                        root,
                        cell["id"],
                        mode="build",
                        out_dir=cells_root / cell["id"],
                        seed_json=cells_root / cell["id"] / "seed.json",
                        bundle=cells_root / cell["id"] / "bundle.json",
                        frontend_dist=cells_root / cell["id"] / "dist",
                        binary=cells_root / cell["id"] / "app",
                        packages_root=base / "packages",
                    )
                    del original

            problems = verify_with(lambda manifest: manifest["signing"].pop("status"))
            self.assertTrue(any("signing.status" in problem for problem in problems), problems)
            problems = verify_with(
                lambda manifest: manifest["signing"].__setitem__("status", "claimed")
            )
            self.assertTrue(any("signing.status" in problem for problem in problems), problems)
            problems = verify_with(
                lambda manifest: manifest["seed"].__setitem__("units", [])
            )
            self.assertTrue(any("seed units" in problem for problem in problems), problems)
            problems = verify_with(
                lambda manifest: manifest["included"].__setitem__(
                    "services",
                    [{
                        "origin": "platform",
                        "module": "host.winsvc",
                        "role": "Host",
                        "name": "service",
                        "kind": "SystemService",
                        "platforms": ["Windows"],
                    }],
                )
            )
            self.assertTrue(
                any("included services differ" in problem for problem in problems), problems
            )
            problems = verify_with(
                lambda manifest: manifest["package"].__setitem__("asset_name", "wrong")
            )
            self.assertTrue(any("asset_name" in problem for problem in problems), problems)

    def test_missing_manifest_and_collisions_are_detected(self) -> None:
        root, oracle, _manifests = repo_inputs()
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            problems = P.verify_artifacts(root, base, ["controller-macos"])
            self.assertTrue(any("packaging manifest missing" in problem for problem in problems))
            first = {
                "cell_id": "full-windows",
                "profile": "full",
                "package": {
                    "directory": "full/shared",
                    "target": "windows",
                    "asset_name": "x_full_windows",
                },
            }
            second = {
                "cell_id": "controller-windows",
                "profile": "controller",
                "package": {
                    "directory": "full/shared",
                    "target": "windows",
                    "asset_name": "x_full_windows",
                },
            }
            problems = P.check_collisions([(base / "a", first), (base / "b", second)])
            self.assertTrue(any("directory collision" in problem for problem in problems))
            self.assertTrue(any("asset name collision" in problem for problem in problems))


class LifecycleTests(unittest.TestCase):
    def test_install_switch_uninstall_removes_residual_assets_and_services(self) -> None:
        root, oracle, manifests = repo_inputs()
        identity = P.identity_snapshot(root)
        full_win = P.stub_manifest_for_cell(
            root, P.find_cell(oracle, "full-windows"), manifests, identity
        )
        controller_win = P.stub_manifest_for_cell(
            root, P.find_cell(oracle, "controller-windows"), manifests, identity
        )
        agent_win = P.stub_manifest_for_cell(
            root, P.find_cell(oracle, "agent-windows"), manifests, identity
        )
        full_mac = P.stub_manifest_for_cell(
            root, P.find_cell(oracle, "full-macos"), manifests, identity
        )
        controller_mac = P.stub_manifest_for_cell(
            root, P.find_cell(oracle, "controller-macos"), manifests, identity
        )
        with tempfile.TemporaryDirectory() as directory:
            state_root = Path(directory)
            user_data = state_root / "user-data" / "config.toml"
            user_data.parent.mkdir(parents=True)
            user_data.write_text("preserve\n", encoding="utf-8")

            first = P.lifecycle_install(state_root, full_win)
            self.assertEqual(first["mode"], "install")
            self.assertIn(identity["service_identifier"], first["installed_services"])
            self.assertIn("vdd", first["installed_assets"])

            switch = P.lifecycle_install(state_root, controller_win)
            self.assertEqual(switch["mode"], "switch")
            self.assertEqual(switch["removed_stale_services"], [identity["service_identifier"]])
            self.assertEqual(switch["removed_stale_assets"], ["vdd"])
            self.assertFalse(
                P.entry_marker(state_root, "services", identity["service_identifier"]).exists()
            )
            self.assertFalse(P.entry_marker(state_root, "assets", "vdd").exists())
            self.assertTrue(user_data.exists())

            agent = P.lifecycle_install(state_root, agent_win)
            self.assertEqual(agent["mode"], "switch")
            self.assertEqual(P.manifest_entries(controller_win)["services"], [])
            back = P.lifecycle_install(state_root, full_win)
            self.assertEqual(back["mode"], "switch")
            self.assertIn(identity["service_identifier"], back["installed_services"])
            self.assertIn("vdd", back["installed_assets"])

            mac = P.lifecycle_install(state_root, full_mac)
            self.assertEqual(mac["mode"], "switch")
            self.assertIn("awdl-helper", mac["installed_assets"])
            mac_switch = P.lifecycle_install(state_root, controller_mac)
            self.assertEqual(mac_switch["mode"], "switch")
            self.assertEqual(mac_switch["removed_stale_assets"], ["awdl-helper"])
            self.assertFalse(P.entry_marker(state_root, "assets", "awdl-helper").exists())

            uninstall = P.lifecycle_uninstall(state_root)
            self.assertEqual(uninstall["removed_assets"], [])
            self.assertEqual(uninstall["removed_services"], [])
            self.assertTrue(user_data.exists())
            self.assertEqual(
                [path for path in (state_root / "installed").rglob("*") if path.is_file()],
                [],
            )

    def test_lifecycle_cli_applies_install_switch_and_uninstall(self) -> None:
        root, oracle, manifests = repo_inputs()
        identity = P.identity_snapshot(root)
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            state_root = base / "state"
            full = P.stub_manifest_for_cell(
                root, P.find_cell(oracle, "full-windows"), manifests, identity
            )
            controller = P.stub_manifest_for_cell(
                root, P.find_cell(oracle, "controller-windows"), manifests, identity
            )
            full_path = base / "full.json"
            controller_path = base / "controller.json"
            write_json(full_path, full)
            write_json(controller_path, controller)
            for manifest_path in (full_path, controller_path):
                result = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_DIR / "profile_packaging.py"),
                        "--lifecycle-apply",
                        "install",
                        "--state-dir",
                        str(state_root),
                        "--manifest",
                        str(manifest_path),
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                )
                self.assertEqual(result.returncode, 0, result.stderr)
            state = json.loads((state_root / "installer-state.json").read_text(encoding="utf-8"))
            self.assertEqual(state["active"]["profile"], "controller")
            self.assertEqual(state["last_transition"]["removed_stale_assets"], ["vdd"])
            result = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_DIR / "profile_packaging.py"),
                    "--lifecycle-apply",
                    "uninstall",
                    "--state-dir",
                    str(state_root),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
