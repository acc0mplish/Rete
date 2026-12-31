#!/usr/bin/env python3
"""Negative and contract tests for the M0-05/M0-06 inventory checker.

Run: python3 -m unittest discover -s docs/prd/tests -v
"""
import copy
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
GEN_PATH = ROOT / "docs/prd/gen_inventory.py"
SPEC = importlib.util.spec_from_file_location("gen_inventory", GEN_PATH)
gen = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gen)


def prepared():
    gen.errors.clear()
    ex = gen.extract()
    own = gen.build_owner_maps()
    prov_table, prov_declarer, _prov_owner = gen.parse_provisional()
    modules = copy.deepcopy(gen.load_manifests())
    return ex, own, prov_table, prov_declarer, modules


def run_manifest_checks(modules, ex, own, prov_table, prov_declarer):
    expected = gen.expected_manifest_owners(own, prov_table, prov_declarer)
    return gen.check_manifests(modules, ex, expected, prov_table, prov_declarer)


class ManifestCompletenessTests(unittest.TestCase):
    def test_denominators_are_frozen(self):
        gen.errors.clear()
        counts = gen.check_denominators(gen.extract())
        self.assertEqual(counts["session_variants"], 60)
        self.assertEqual(counts["file_msg"], 8)
        self.assertEqual(counts["datagram"], 7)
        self.assertEqual(counts["session_mode"], 7)
        self.assertEqual(counts["device_action"], 4)
        self.assertEqual(counts["refusal"], 6)
        self.assertEqual(counts["commands"], 44)
        self.assertEqual(counts["config_scalar_keys"], 25)
        self.assertEqual(counts["config_sections"], 7)
        self.assertEqual(counts["actions"], 24)
        self.assertEqual(counts["notice_kinds"], 9)
        self.assertEqual(counts["device_fields"], 16)
        self.assertEqual(gen.errors, [])

    def test_declaration_removed_fails(self):
        ex, own, prov_table, prov_declarer, modules = prepared()
        for m in modules:
            if m["id"] == "core.host":
                m["protocol_variants"].remove("HostMsg::Hello")
        stats = run_manifest_checks(modules, ex, own, prov_table, prov_declarer)
        self.assertTrue(any("미매핑 HostMsg::Hello" in e for e in gen.errors), gen.errors)
        self.assertGreaterEqual(stats["protocol_variants"]["unique"], 0)

    def test_duplicate_declaration_fails(self):
        ex, own, prov_table, prov_declarer, modules = prepared()
        for m in modules:
            if m["id"] == "core.proto":
                m["protocol_variants"].append("HostMsg::Hello")
        run_manifest_checks(modules, ex, own, prov_table, prov_declarer)
        self.assertTrue(
            any("중복 선언" in e and "HostMsg::Hello" in e for e in gen.errors), gen.errors
        )

    def test_exact_action_owners(self):
        ex, own, _, _, modules = prepared()
        expected = {
            "DropOtpAccess": ["core.ui-shell"],
            "EndTerminal": ["terminal"],
            "ForgetPaired": ["core.identity"],
            "KickAll": ["core.host"],
            "NewCode": ["core.identity"],
            "NewPairing": ["core.identity"],
            "OpenOtpPanel": ["core.ui-shell"],
            "OpenPermission": ["core.ui-shell"],
            "PrepareOtpAccess": ["core.ui-shell"],
            "Quit": ["core.ui-shell"],
            "RefreshAutostart": ["system.autostart"],
            "RepairAwdl": ["system.awdl"],
            "SetAutostart": ["system.autostart"],
            "SetLockOnEnd": ["core.host"],
            "SetPauseAwdl": ["system.awdl"],
            "SetPreventSleep": ["system.power"],
            "SetPrivacySettings": ["display.privacy"],
            "SetRemoteTerminal": ["terminal"],
            "SetUsbKeyboardMouse": ["usb.dock"],
            "SetViewOnly": ["session.view-only"],
            "SetVirtualDisplayGpu": ["display.virtual"],
            "SetWaylandMode": ["platform.capture-backends"],
            "StartService": ["host.winsvc"],
            "Uninstall": ["system.maintenance"],
        }
        self.assertEqual(gen.errors, [])
        self.assertEqual(own["Action"], expected)
        self.assertCountEqual((name for name, _ in ex["Action"]), expected.keys())
        self.assertCountEqual(
            ((name, m["id"]) for m in modules for name in m["actions"]),
            ((name, owner) for name, [owner] in expected.items()),
        )

    def test_duplicate_action_declaration_fails(self):
        ex, own, prov_table, prov_declarer, modules = prepared()
        for m in modules:
            if m["id"] == "terminal":
                m["actions"].append("KickAll")
        run_manifest_checks(modules, ex, own, prov_table, prov_declarer)
        self.assertTrue(any("중복 선언" in e and "KickAll" in e for e in gen.errors), gen.errors)

    def test_joint_module_standalone_requires_both_owners(self):
        ex, own, prov_table, prov_declarer, modules = prepared()
        for m in modules:
            if m["id"] == "files.manager":
                m["protocol_variants"].remove("SessionMode::ModuleStandalone")
        run_manifest_checks(modules, ex, own, prov_table, prov_declarer)
        self.assertTrue(
            any("공동 선언 불일치" in e and "SessionMode::ModuleStandalone" in e for e in gen.errors),
            gen.errors,
        )

    def test_provisional_owner_mismatch_fails(self):
        ex, own, prov_table, prov_declarer, modules = prepared()
        for m in modules:
            if m["id"] == "core.controller":
                m["provisional_declarations"].remove("quality")
            if m["id"] == "devices.address-book":
                m["provisional_declarations"].append("quality")
        run_manifest_checks(modules, ex, own, prov_table, prov_declarer)
        self.assertTrue(any("quality" in e for e in gen.errors), gen.errors)

    def test_valid_manifests_pass(self):
        ex, own, prov_table, prov_declarer, modules = prepared()
        stats = run_manifest_checks(modules, ex, own, prov_table, prov_declarer)
        self.assertEqual(gen.errors, [])
        self.assertEqual(stats["protocol_variants"]["unique"], 92)
        self.assertEqual(stats["protocol_variants"]["entries"], 93)
        self.assertEqual(stats["commands"]["unique"], 44)
        self.assertEqual(stats["config_keys"]["unique"], 32)
        self.assertEqual(stats["actions"]["unique"], 24)
        self.assertEqual(stats["notice_kinds"]["unique"], 9)
        self.assertEqual(stats["shared_fields"]["unique"], 16)
        self.assertEqual(stats["provisional_declarations"]["unique"], 4)


class AppendixDtests(unittest.TestCase):
    def test_appendix_d_overlap_reproduced(self):
        errors = gen.appendix_d_overlap_errors(
            [("HostMsg", 28, "ModuleControl")],
            [("HostMsg", 28, "VirtualLayout")],
        )
        self.assertTrue(any("번호 충돌" in e for e in errors), errors)

    def test_overlapping_inventory_variant_fails(self):
        gen.errors.clear()
        appendix = gen.parse_appendix_d()
        inv_text = (ROOT / "docs/prd/INVENTORY.md").read_text(encoding="utf-8")
        mutated = inv_text.replace("| 28 | `VirtualLayout` | `display.virtual` |", "| 29 | `VirtualLayout` | `display.virtual` |", 1)
        self.assertNotEqual(mutated, inv_text)
        gen.check_appendix_d(mutated, gen.extract(), appendix)
        self.assertTrue(any("번호 충돌" in e for e in gen.errors), gen.errors)

    def test_actual_appendix_d_has_zero_overlap(self):
        gen.errors.clear()
        appendix = gen.parse_appendix_d()
        inv_text = (ROOT / "docs/prd/INVENTORY.md").read_text(encoding="utf-8")
        new_names = {(d, n) for d, _num, n in appendix}
        existing = [
            r for r in gen.parse_inventory_section3(inv_text)
            if (r[0], r[2]) not in new_names
        ]
        self.assertEqual(gen.appendix_d_overlap_errors(appendix, existing), [])
        info = gen.check_appendix_d(inv_text, gen.extract(), appendix)
        self.assertEqual(info["intersection"], 0)
        self.assertEqual(gen.errors, [])


class RoleCodePathTests(unittest.TestCase):
    def test_actual_role_code_paths_pass(self):
        gen.errors.clear()
        modules = gen.load_manifests()
        inv_text = (ROOT / "docs/prd/INVENTORY.md").read_text(encoding="utf-8")
        info = gen.check_role_paths(modules, inv_text)
        self.assertEqual(gen.errors, [])
        self.assertEqual(info["diff"], 0)
        self.assertEqual(info["shared_paths"], 15)
        self.assertEqual(info["stale_allowlist"], 0)
        self.assertGreater(info["exact_paths"], 0)
        self.assertGreaterEqual(len(info["glob_patterns"]), 1)
        for pattern, count in info["glob_patterns"]:
            self.assertGreaterEqual(count, 1, pattern)
        self.assertTrue(
            any(pattern == "crates/rete-proto/src/*.rs" and count >= 1
                for pattern, count in info["glob_patterns"]),
            info["glob_patterns"],
        )
        self.assertGreater(info["residual_files"], 0)

    def test_exact_path_missing_fails(self):
        gen.errors.clear()
        modules = copy.deepcopy(gen.load_manifests())
        inv_text = (ROOT / "docs/prd/INVENTORY.md").read_text(encoding="utf-8")
        for m in modules:
            if m["id"] == "core.proto":
                m["role_code_paths"]["host"].append("no/such/file.rs")
        gen.check_role_paths(modules, inv_text)
        self.assertTrue(
            any("exact 경로 없음 no/such/file.rs" in e for e in gen.errors), gen.errors
        )

    def test_glob_and_ellipsis_matching(self):
        gen.errors.clear()
        self.assertTrue(gen.is_pattern("crates/rete-proto/src/*.rs"))
        self.assertTrue(gen.is_pattern("crates/rete-proto/src/..."))
        self.assertGreaterEqual(gen.pattern_match_count("crates/rete-proto/src/*.rs"), 1)
        self.assertGreaterEqual(gen.pattern_match_count("crates/rete-proto/src/..."), 1)
        self.assertEqual(gen.pattern_match_count("no/such/*.rs"), 0)
        self.assertEqual(gen.pattern_match_count("no/such/..."), 0)

    def test_glob_without_match_fails(self):
        gen.errors.clear()
        modules = copy.deepcopy(gen.load_manifests())
        inv_text = (ROOT / "docs/prd/INVENTORY.md").read_text(encoding="utf-8")
        for m in modules:
            if m["id"] == "core.proto":
                m["role_code_paths"]["host"].append("no/such/*.rs")
        gen.check_role_paths(modules, inv_text)
        self.assertTrue(
            any("glob 매칭 0 no/such/*.rs" in e for e in gen.errors), gen.errors
        )

    def test_zero_glob_patterns_fails(self):
        gen.errors.clear()
        modules = [
            {
                "id": "core.proto",
                "role_code_paths": {"host": ["crates/rete-proto/src/files.rs"]},
            }
        ]
        inv_text = (
            "## 2. 모듈과 현재 위치\n\n"
            "| 모듈 | kind | 현재 위치 |\n"
            "|---|---|---|\n"
            "| `core.proto` | Core | `crates/rete-proto/src/files.rs` |\n\n"
            "## 3. 세션 메시지\n"
        )
        gen.check_role_paths(modules, inv_text)
        self.assertTrue(
            any("glob·... 패턴 0" in e for e in gen.errors), gen.errors
        )

    def test_stale_shared_allowlist_fails(self):
        gen.errors.clear()
        allowlist = gen.parse_shared_allowlist()
        self.assertEqual(len(allowlist), 15)
        self.assertEqual({p for p in allowlist if p.endswith("/")}, {"client/src-tauri/src/host/capture/", "server/src/broker/"})
        for name in ("desktop_build.rs", "feature_status.rs", "feature_status/stream.rs",
                     "windows_readiness.rs", "status/lock_on_end.rs"):
            self.assertEqual(allowlist[f"client/src-tauri/src/{name}"], {"core.ui-shell", "core.host"})
        stale_key = next(iter(allowlist))
        errors = gen.shared_allowlist_errors(allowlist, {p: owners for p, owners in allowlist.items() if p != stale_key})
        self.assertTrue(any("썩은 예외" in e and stale_key in e for e in errors), errors)


class TrackedFileSourceTests(unittest.TestCase):
    def test_tracked_files_exclude_generated_wasm(self):
        files = gen.tracked_files()
        self.assertIn("docs/prd/gen_inventory.py", files)
        self.assertNotIn("client/src/lib/riv_web.wasm", files)

    def test_glob_helpers_match_only_supplied_tracked_files(self):
        files = [
            "client/src/lib/a.ts",
            "client/src/lib/b.ts",
            "client/src/lib/backend/web.ts",
            "client/src/lib/riv_web.wasm",
        ]
        self.assertEqual(gen.glob_paths("client/src/lib/*.ts", files), files[:2])
        self.assertEqual(
            gen.glob_paths("client/src/lib/...", files),
            files,
        )
        self.assertTrue(gen.path_matches_glob("client/src/lib/backend/web.ts", "client/src/lib/..."))
        self.assertFalse(gen.path_matches_glob("client/src/lib/backend/web.ts", "client/src/lib/*.ts"))
        self.assertEqual(gen.walk_files_under("client/src/lib/", files), set(files))
        self.assertTrue(gen.is_tracked_dir("client/src/lib/", files))
        self.assertFalse(gen.is_tracked_dir("no/such/", files))

    def test_tracked_files_reflect_working_tree_existence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(
                ["git", "init", "-q"],
                cwd=root,
                check=True,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
            )
            (root / ".gitignore").write_text("generated.wasm\n", encoding="utf-8")
            (root / "tracked.txt").write_text("tracked\n", encoding="utf-8")
            (root / "deleted.txt").write_text("deleted\n", encoding="utf-8")
            source = root / "crates" / "rete-proto" / "src"
            source.mkdir(parents=True)
            (source / "alive.rs").write_text("fn alive() {}\n", encoding="utf-8")
            (source / "gone.rs").write_text("fn gone() {}\n", encoding="utf-8")
            subprocess.run(
                [
                    "git",
                    "add",
                    ".gitignore",
                    "tracked.txt",
                    "deleted.txt",
                    "crates/rete-proto/src/alive.rs",
                    "crates/rete-proto/src/gone.rs",
                ],
                cwd=root,
                check=True,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
            )
            (root / "deleted.txt").unlink()
            (source / "gone.rs").unlink()
            (root / "untracked.txt").write_text("untracked\n", encoding="utf-8")
            (source / "new.rs").write_text("fn new() {}\n", encoding="utf-8")
            (root / "generated.wasm").write_bytes(b"\0asm")
            with mock.patch.object(gen, "ROOT", root):
                files = gen.tracked_files()
                listed_source = gen.source_files()
                globbed = gen.glob_paths("crates/rete-proto/src/*.rs")
        self.assertIn(".gitignore", files)
        self.assertIn("tracked.txt", files)
        self.assertIn("untracked.txt", files)
        self.assertIn("crates/rete-proto/src/alive.rs", files)
        self.assertIn("crates/rete-proto/src/new.rs", files)
        self.assertNotIn("deleted.txt", files)
        self.assertNotIn("crates/rete-proto/src/gone.rs", files)
        self.assertNotIn("generated.wasm", files)
        self.assertCountEqual(
            listed_source,
            [
                "crates/rete-proto/src/alive.rs",
                "crates/rete-proto/src/new.rs",
            ],
        )
        self.assertCountEqual(
            globbed,
            [
                "crates/rete-proto/src/alive.rs",
                "crates/rete-proto/src/new.rs",
            ],
        )

    def test_untracked_generated_file_does_not_change_role_path_counts(self):
        gen.errors.clear()
        modules = gen.load_manifests()
        inv_text = (ROOT / "docs/prd/INVENTORY.md").read_text(encoding="utf-8")
        before = gen.check_role_paths(modules, inv_text)
        generated = ROOT / "client/src/lib/riv_web.wasm"
        existed = generated.exists()
        if not existed:
            generated.write_bytes(b"\0asm")
        try:
            gen.errors.clear()
            after = gen.check_role_paths(modules, inv_text)
        finally:
            if not existed:
                generated.unlink()
        self.assertEqual(gen.errors, [])
        self.assertEqual(before["covered_files"], after["covered_files"])
        self.assertEqual(before["residual_files"], after["residual_files"])
        before_rows = {r["path"]: r for r in before["residual_rows"]}
        after_rows = {r["path"]: r for r in after["residual_rows"]}
        self.assertEqual(before_rows["client/src/lib/"], after_rows["client/src/lib/"])


class OutputContractTests(unittest.TestCase):
    def test_check_output_states_scope_and_seed_freeze(self):
        proc = subprocess.run(
            [sys.executable, str(GEN_PATH), "--check"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**os.environ, "PYTHONUTF8": "1"},
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("데스크톱+프로토콜 범위", proc.stdout)
        self.assertIn("시드 동결 선언 가능", proc.stdout)
        self.assertIn("부록 D 신규 variant 12행", proc.stdout)

    def test_inventory_states_scope(self):
        text = (ROOT / "docs/prd/INVENTORY.md").read_text(encoding="utf-8")
        self.assertIn("데스크톱+프로토콜 범위", text)
        self.assertIn("completeness 주장", text)


if __name__ == "__main__":
    unittest.main()
