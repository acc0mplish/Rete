#!/usr/bin/env python3
"""Tests for the M2 rename readiness preflight checker.

Covers positive fixture scans, frozen-string separation, appendix E
missing/malformed row failures, unresolved decision reporting, explicit
resolved decision markers, exclusions, and ``--check`` exit-code behavior while
the rename is intentionally not started.
"""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ci/check_rename_readiness.py"
PRD = ROOT / "docs/prd/PRD-rest-categories.md"

SPEC = importlib.util.spec_from_file_location("check_rename_readiness", SCRIPT)
checker = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = checker
SPEC.loader.exec_module(checker)


def default_rows(unresolved: bool = True) -> dict[str, tuple[str, str, str]]:
    return {
        "제품명": ("`Airhand`", "`Rete`", "일괄 치환"),
        "앱 식별자": (
            "`app.airhand.client`",
            "미결(번들 ID 체계 확정 필요)" if unresolved else "`rete.client`",
            "업데이트 연속성과 스토어 등록을 함께 결정한 뒤 교체",
        ),
        "Rust 패키지·라이브러리": ("`airhand-proto`", "`rete-*`", "일괄 치환"),
        "서버 DB 파일": (
            "`airhand.db`",
            "미결(파일명 이주 필요)" if unresolved else "`rete.db`",
            "데이터 마이그레이션 검증",
        ),
        "환경 변수": ("`AIRHAND_*`", "`RETE_*`", "1개 메이저 병행 수용"),
        "서명·파생 도메인 문자열": ("`airhand-approval-v1`", "`rete-approval-v1`", "이중 수용"),
        "프로토콜 ALPN": ("`airhand/1`", "동결(교체 금지)", "wire 문자열"),
        "Noise prologue·페어링 문자열": ("PRD-1 0장 1항", "동결(교체 금지)", "wire 문자열"),
        "감사 로그 경로 (M1 설계)": (
            "`/var/lib/airhand/audit.log`",
            "미결" if unresolved else "`/var/lib/rete/audit.log`",
            "이주 규칙",
        ),
        "내부 식별자": (
            "`airhand-clipfiles`",
            "`rete-*` 계열",
            "wire 노출 여부를 항목별로 확인한 뒤 교체"
            if unresolved
            else "확정된 이름으로 교체",
        ),
        "업데이트 설정·자산명": (
            "`AIRHAND_UPDATE_REPO`",
            "`rete` 계열 + 프로필 ID",
            "M2에서 집행",
        ),
        "빌드 서명 설정": (
            "`airhand.keystore`",
            "미결" if unresolved else "`rete.keystore`",
            "M2 패키징과 함께",
        ),
        "UI·로케일 문자열": ("en·ko 리소스", "`Rete`", "리소스 일괄 치환"),
    }


def render_appendix(
    rows: dict[str, tuple[str, str, str]],
    *,
    heading: str = "## 부록 E. 개명 교체 표 (test)",
) -> str:
    lines = [
        heading,
        "",
        "| 대상 | 현재 식별자 (2026-12-23 확인 위치) | 개명 후 값 | 교체 방식 |",
        "|---|---|---|---|",
    ]
    for target, (current, after, method) in rows.items():
        lines.append(f"| {target} | {current} | {after} | {method} |")
    return "\n".join(lines) + "\n"


def replace_row_line(text: str, target: str, new_line: str) -> str:
    lines = text.splitlines()
    for index, line in enumerate(lines):
        if line.startswith(f"| {target} |"):
            lines[index] = new_line
            return "\n".join(lines) + "\n"
    raise AssertionError(f"row not found: {target}")


class RenameReadinessTestBase(unittest.TestCase):
    def run_script(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**os.environ, "PYTHONUTF8": "1"},
        )

    def make_fixture(
        self,
        *,
        files: dict[str, str | bytes] | None = None,
        unresolved: bool = True,
        rows: dict[str, tuple[str, str, str]] | None = None,
        appendix_text: str | None = None,
    ) -> tuple[Path, Path]:
        handle = tempfile.TemporaryDirectory()
        self.addCleanup(handle.cleanup)
        base = Path(handle.name)
        root = base / "repo"
        root.mkdir()
        prd = base / "PRD-rest-categories.md"
        if appendix_text is None:
            appendix_text = render_appendix(
                rows if rows is not None else default_rows(unresolved=unresolved)
            )
        prd.write_text(appendix_text, encoding="utf-8")
        for rel, content in (files or {}).items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(content, bytes):
                path.write_bytes(content)
            else:
                path.write_text(content, encoding="utf-8")
        return root, prd

    def run_fixture_json(
        self, root: Path, prd: Path, *args: str
    ) -> tuple[subprocess.CompletedProcess[str], dict]:
        proc = self.run_script(
            "--root",
            str(root),
            "--prd",
            str(prd),
            "--json",
            "--max-samples",
            "20",
            *args,
        )
        try:
            data = json.loads(proc.stdout)
        except json.JSONDecodeError:
            self.fail(f"invalid JSON output: {proc.stdout!r}\nstderr: {proc.stderr!r}")
        return proc, data


class RepositoryIntegrationTests(RenameReadinessTestBase):
    def test_checked_in_repository_preflight_passes(self) -> None:
        proc = self.run_script("--root", str(ROOT), "--check", "--json", "--max-samples", "500")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["ok"], data["errors"])
        self.assertEqual(data["appendix"]["rows_parsed"], 13)
        self.assertEqual(data["appendix"]["categories_parsed"], 11)
        self.assertEqual(set(data["categories"]), set(checker.CATEGORY_BY_ID))
        frozen = data["categories"]["frozen_wire"]
        self.assertTrue(frozen["frozen"])
        self.assertTrue(frozen["must_not_change"])
        self.assertGreater(frozen["count"], 0)
        frozen_texts = {sample["text"] for sample in frozen["samples"]}
        self.assertTrue(
            {"airhand/1", "airhand-direct/1", "airhand e2e 9", "airhand pairing 9"}
            <= frozen_texts
        )
        decisions = {item["id"]: item for item in data["decisions"]}
        self.assertEqual(set(decisions), {spec.id for spec in checker.DECISION_SPECS})
        self.assertTrue(all(item["status"] == "resolved" for item in decisions.values()))
        self.assertTrue(
            all(item["resolution_marker"] for item in decisions.values()),
            decisions,
        )
        summary = data["summary"]
        rename_remaining = sum(
            category["remaining_count"]
            for category in data["categories"].values()
            if category["disposition"] == "rename"
        )
        legacy_allowed = sum(
            category["legacy_allowed_count"]
            for category in data["categories"].values()
            if category["disposition"] == "rename"
        )
        self.assertEqual(rename_remaining, summary["rename_target_occurrences_remaining"])
        self.assertEqual(legacy_allowed, summary["legacy_allowed_occurrences"])
        self.assertEqual(
            legacy_allowed,
            sum(summary["legacy_allowed_by_entry"].values()),
        )
        self.assertGreater(summary["legacy_allowed_occurrences"], 0)
        legacy_entries = {
            entry["id"] for entry in data["legacy_allowlist"]["entries"]
        }
        for expected_entry in (
            "d1-legacy-app-ids",
            "d1-standalone-data-path",
            "d4-persisted-os-identifiers",
            "compat-env-aliases",
            "compat-domain-dual-accept",
            "legacy-db-migration",
            "legacy-audit-migration",
        ):
            self.assertIn(expected_entry, legacy_entries)
        self.assertEqual(summary["appendix_rows_parsed"], 13)
        self.assertEqual(summary["unresolved_decision_count"], 0)
        self.assertEqual(summary["unresolved_decision_total"], 5)


class FixtureScanTests(RenameReadinessTestBase):
    def test_categories_counts_samples_and_frozen_separation(self) -> None:
        files = {
            "client/src-tauri/tauri.conf.json": (
                '{"productName":"Airhand","identifier":"app.airhand.client"}\n'
            ),
            "client/src/locales/en.ts": '"app.title": "Airhand",\n',
            "crates/rete-proto/Cargo.toml": 'name = "airhand-proto"\n',
            "client/src-tauri/Cargo.toml": 'name = "airhand"\n',
            "server/src/main.rs": (
                'let db = "airhand.db";\n'
                'let env = "AIRHAND_SERVER";\n'
            ),
            "crates/rete-approval/src/lib.rs": (
                'pub const DOMAIN: &str = "airhand-approval-v1";\n'
            ),
            "crates/rete-proto/src/lib.rs": (
                'pub const ALPN: &[u8] = b"airhand/1";\n'
                'pub const DIRECT: &[u8] = b"airhand-direct/1";\n'
            ),
            "crates/rete-proto/src/handshake.rs": (
                'let p = b"airhand e2e 9";\n'
                'let q = b"airhand pairing 9";\n'
            ),
            "crates/rete-audit/src/paths.rs": (
                'const LOG: &str = "/var/lib/airhand/audit.log";\n'
            ),
            "client/src-tauri/src/single_instance.rs": (
                'format!("airhand.single-instance.{}", uid);\n'
                'format!("airhand-clipfiles");\n'
            ),
            "android/app/build.gradle.kts": (
                'val u = setting("airhand.updateRepo", "AIRHAND_UPDATE_REPO")\n'
                'val k = setting("airhand.keystore", "AIRHAND_KEYSTORE")\n'
                'val asset = "Airhand_1.2.3_macos-arm64.dmg"\n'
            ),
            # Excluded directories must not contribute counts or samples.
            "target/stale.rs": 'let x = "airhand-proto";\n',
            ".git/HEAD": 'ref: airhand-proto\n',
            ".claude/worktrees/other/x.ts": 'const x = "Airhand";\n',
            "client/src/generated/moduleRegistry.ts": 'const x = "airhand-proto";\n',
            "node_modules/pkg/index.js": 'const x = "airhand-proto";\n',
            "assets/logo.png": b"\x89PNG\r\n\x1a\nairhand-proto\x00",
        }
        root, prd = self.make_fixture(files=files)
        proc, data = self.run_fixture_json(root, prd, "--check")

        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"], data["errors"])
        self.assertEqual(data["summary"]["scanned_files"], 11)
        self.assertEqual(data["summary"]["binary_files_skipped"], 1)

        categories = data["categories"]
        expected_counts = {
            "product_name_ui": 2,
            "app_ids": 1,
            "rust_packages": 2,
            "server_db": 1,
            "env_vars": 2,
            "signing_domains": 1,
            "frozen_wire": 4,
            "audit_paths": 1,
            "internal_identifiers": 2,
            "update_settings": 3,
            "build_signing": 1,
        }
        for category_id, expected in expected_counts.items():
            with self.subTest(category=category_id):
                self.assertEqual(categories[category_id]["count"], expected)

        all_paths = {
            sample["path"]
            for category in categories.values()
            for sample in category["samples"]
        }
        for excluded in (
            "target/stale.rs",
            ".git/HEAD",
            ".claude/worktrees/other/x.ts",
            "client/src/generated/moduleRegistry.ts",
            "node_modules/pkg/index.js",
            "assets/logo.png",
        ):
            self.assertNotIn(excluded, all_paths)

        product_samples = {(s["path"], s["line"]) for s in categories["product_name_ui"]["samples"]}
        self.assertIn(("client/src-tauri/tauri.conf.json", 1), product_samples)
        self.assertIn(("client/src/locales/en.ts", 1), product_samples)

        frozen_texts = {s["text"] for s in categories["frozen_wire"]["samples"]}
        self.assertEqual(
            {"airhand/1", "airhand-direct/1", "airhand e2e 9", "airhand pairing 9"},
            frozen_texts,
        )
        for category_id, category in categories.items():
            if category_id == "frozen_wire":
                continue
            for sample in category["samples"]:
                self.assertNotIn(
                    sample["text"],
                    {"airhand/1", "airhand-direct/1", "airhand e2e 9", "airhand pairing 9"},
                )

        # AIRHAND_UPDATE_REPO belongs to update settings, not the generic env bucket;
        # AIRHAND_KEYSTORE remains a generic env var while its Gradle property is build signing.
        self.assertTrue(categories["update_settings"]["must_not_change"] is False)
        self.assertEqual(categories["build_signing"]["samples"][0]["text"], "airhand.keystore")
        env_texts = {s["text"] for s in categories["env_vars"]["samples"]}
        self.assertEqual({"AIRHAND_SERVER", "AIRHAND_KEYSTORE"}, env_texts)
        update_texts = {s["text"] for s in categories["update_settings"]["samples"]}
        self.assertIn("AIRHAND_UPDATE_REPO", update_texts)
        self.assertIn("airhand.updateRepo", update_texts)
        self.assertIn("Airhand_1.2.3_macos-arm64.dmg", update_texts)

        self.assertEqual(categories["app_ids"]["remaining_count"], 0)
        self.assertEqual(categories["app_ids"]["legacy_allowed_count"], 1)
        self.assertEqual(categories["product_name_ui"]["remaining_count"], 2)
        self.assertEqual(categories["rust_packages"]["remaining_count"], 2)
        self.assertEqual(categories["env_vars"]["remaining_count"], 0)
        self.assertEqual(categories["env_vars"]["legacy_allowed_count"], 2)
        self.assertEqual(categories["server_db"]["legacy_allowed_count"], 1)
        self.assertEqual(categories["signing_domains"]["legacy_allowed_count"], 1)
        self.assertEqual(categories["audit_paths"]["legacy_allowed_count"], 1)
        self.assertEqual(categories["internal_identifiers"]["legacy_allowed_count"], 2)
        self.assertEqual(categories["update_settings"]["legacy_allowed_count"], 3)
        self.assertEqual(categories["build_signing"]["legacy_allowed_count"], 1)

        summary = data["summary"]
        self.assertEqual(
            summary["rename_target_occurrences_remaining"],
            sum(
                category["remaining_count"]
                for category in categories.values()
                if category["disposition"] == "rename"
            ),
        )
        self.assertEqual(summary["rename_target_occurrences_remaining"], 4)
        self.assertEqual(
            summary["legacy_allowed_occurrences"],
            sum(
                category["legacy_allowed_count"]
                for category in categories.values()
                if category["disposition"] == "rename"
            ),
        )
        self.assertEqual(summary["legacy_allowed_occurrences"], 12)
        self.assertIn("d1-legacy-app-id", summary["legacy_allowed_by_category"])
        self.assertIn("compat-fallback-code", summary["legacy_allowed_by_category"])
        self.assertIn("legacy-migration", summary["legacy_allowed_by_category"])
        self.assertIn("d4-persisted-os", summary["legacy_allowed_by_category"])
        self.assertEqual(summary["frozen_wire_occurrences"], 4)
        self.assertEqual(summary["rename_target_categories_with_remaining"], 2)
        self.assertEqual(summary["rename_target_categories_total"], 10)

    def test_frozen_strings_are_not_rename_targets(self) -> None:
        files = {
            "crates/proto/src/lib.rs": (
                'pub const ALPN: &[u8] = b"airhand/1";\n'
                'pub const DIRECT_ALPN: &[u8] = b"airhand-direct/1";\n'
            ),
            "crates/proto/src/handshake.rs": (
                'let p = b"airhand e2e 9";\n'
                'let q = b"airhand pairing 9";\n'
            ),
            "crates/proto/Cargo.toml": 'name = "airhand-proto"\n',
        }
        root, prd = self.make_fixture(files=files)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        categories = data["categories"]
        self.assertEqual(categories["frozen_wire"]["count"], 4)
        self.assertTrue(categories["frozen_wire"]["must_not_change"])
        self.assertEqual(categories["rust_packages"]["count"], 1)
        for category_id, category in categories.items():
            if category_id in {"frozen_wire", "rust_packages"}:
                continue
            self.assertEqual(category["count"], 0, category_id)
        self.assertEqual(data["summary"]["rename_target_occurrences_remaining"], 1)
        self.assertEqual(data["summary"]["frozen_wire_occurrences"], 4)

    def test_standalone_lowercase_tokens_url_scheme_cert_san_and_data_path(self) -> None:
        files = {
            "ios/project.yml": "    CFBundleURLSchemes: [airhand]\n",
            "ios/Airhand/Core/AppModel.swift": (
                'guard url.scheme == "airhand" else { return }\n'
            ),
            "server/src/main.rs": (
                'let names = env_or("AIRHAND_CERT_NAMES", "airhand,localhost");\n'
            ),
            "client/build-identity.json": '{\n  "data_path": "airhand"\n}\n',
            # Negative words that merely start with "airhand" must not match.
            "docs/notes.txt": "airhandler airhanded myairhand preairhand\n",
        }
        root, prd = self.make_fixture(files=files)
        proc, data = self.run_fixture_json(root, prd, "--check")

        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"], data["errors"])
        categories = data["categories"]
        self.assertEqual(categories["internal_identifiers"]["count"], 4)
        self.assertEqual(categories["env_vars"]["count"], 1)
        internal_samples = categories["internal_identifiers"]["samples"]
        self.assertEqual(
            {
                "ios/project.yml",
                "ios/Airhand/Core/AppModel.swift",
                "server/src/main.rs",
                "client/build-identity.json",
            },
            {sample["path"] for sample in internal_samples},
        )
        self.assertTrue(all(sample["text"] == "airhand" for sample in internal_samples))
        self.assertTrue(
            all("standalone lowercase airhand" in sample["label"] for sample in internal_samples)
        )
        for category_id, category in categories.items():
            if category_id in {"internal_identifiers", "env_vars"}:
                continue
            self.assertEqual(category["count"], 0, category_id)
        all_texts = {
            sample["text"]
            for category in categories.values()
            for sample in category["samples"]
        }
        for negative in ("airhandler", "airhanded", "myairhand", "preairhand"):
            self.assertNotIn(negative, all_texts)

    def test_airhand_client_package_name_is_classified_as_package(self) -> None:
        files = {
            "client/package.json": '{\n  "name": "airhand-client"\n}\n',
            "client/package-lock.json": (
                '{\n  "name": "airhand-client",\n'
                '  "packages": { "": { "name": "airhand-client" } }\n}\n'
            ),
        }
        root, prd = self.make_fixture(files=files)
        proc, data = self.run_fixture_json(root, prd, "--check")

        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        categories = data["categories"]
        self.assertEqual(categories["rust_packages"]["count"], 3)
        self.assertEqual(categories["internal_identifiers"]["count"], 0)
        self.assertTrue(
            all(
                sample["text"] == "airhand-client"
                for sample in categories["rust_packages"]["samples"]
            )
        )
        self.assertIn("client/package.json", {
            sample["path"] for sample in categories["rust_packages"]["samples"]
        })

    def test_source_dirs_named_build_gen_and_generated_are_scanned(self) -> None:
        files = {
            "build/source.ts": 'const pkg = "airhand-proto";\n',
            "gen/source.ts": 'const pkg = "airhand-proto";\n',
            "out/source.ts": 'const pkg = "airhand-proto";\n',
            "dist/source.ts": 'const pkg = "airhand-proto";\n',
            "server/src/generated/source.rs": 'let product = "Airhand";\n',
            "client/src/build/source.rs": 'let product = "Airhand";\n',
        }
        root, prd = self.make_fixture(files=files)
        proc, data = self.run_fixture_json(root, prd, "--check")

        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"], data["errors"])
        self.assertEqual(data["summary"]["scanned_files"], 6)
        categories = data["categories"]
        self.assertEqual(categories["rust_packages"]["count"], 4)
        self.assertEqual(categories["product_name_ui"]["count"], 2)
        sampled_paths = {
            sample["path"]
            for category in categories.values()
            for sample in category["samples"]
        }
        self.assertEqual(set(files), sampled_paths)
        self.assertNotIn("build", data["summary"]["excluded_dir_names"])
        self.assertNotIn("gen", data["summary"]["excluded_dir_names"])
        self.assertNotIn("generated", data["summary"]["excluded_dir_names"])

    def test_path_specific_generated_dirs_are_still_skipped(self) -> None:
        files = {
            "src/main.ts": 'const product = "Airhand";\n',
            "client/src/generated/moduleRegistry.ts": 'const pkg = "airhand-proto";\n',
            "client/src-tauri/gen/apple/main.swift": 'let x = "Airhand"\n',
            "client/dist/assets/app.js": 'const x = "Airhand";\n',
            "client/build/index.html": "Airhand\n",
            "android/app/build/generated/R.java": 'class R { String x = "Airhand"; }\n',
            "web/dist/app.js": 'const x = "Airhand";\n',
        }
        root, prd = self.make_fixture(files=files)
        proc, data = self.run_fixture_json(root, prd, "--check")

        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(data["summary"]["scanned_files"], 1)
        categories = data["categories"]
        self.assertEqual(categories["product_name_ui"]["count"], 1)
        self.assertEqual(categories["rust_packages"]["count"], 0)
        self.assertEqual(
            {"src/main.ts"},
            {
                sample["path"]
                for category in categories.values()
                for sample in category["samples"]
            },
        )
        self.assertIn(
            "client/src-tauri/gen", data["summary"]["excluded_dir_paths"]
        )
        self.assertIn("android/app/build", data["summary"]["excluded_dir_paths"])

    def test_large_text_file_streams_beyond_binary_probe_prefix(self) -> None:
        # The first line places a multibyte UTF-8 codepoint across the 8 KiB
        # binary probe boundary; the match is on the following line.
        content = ("가" * 3000 + "\n") + 'const product = "Airhand";\n'
        root, prd = self.make_fixture(files={"src/large.ts": content})
        proc, data = self.run_fixture_json(root, prd, "--check")

        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        samples = data["categories"]["product_name_ui"]["samples"]
        self.assertEqual(len(samples), 1)
        self.assertEqual(samples[0]["path"], "src/large.ts")
        self.assertEqual(samples[0]["line"], 2)
        self.assertEqual(samples[0]["text"], "Airhand")

    def test_scan_does_not_read_whole_files_as_bytes(self) -> None:
        root, _ = self.make_fixture(
            files={
                "src/main.ts": 'const product = "Airhand";\n',
                "assets/blob.dat": b"\x00" + b"x" * 200000,
            }
        )
        with mock.patch.object(
            Path, "read_bytes", side_effect=AssertionError("read_bytes called")
        ):
            categories, scanned_files, binary_skipped, errors = checker.scan_repository(
                root, max_samples=5
            )
        self.assertEqual(errors, [])
        self.assertEqual(scanned_files, 1)
        self.assertEqual(binary_skipped, 1)
        self.assertEqual(categories["product_name_ui"].count, 1)

    def test_check_mode_reports_remaining_progress_without_failing(self) -> None:
        root, prd = self.make_fixture(
            files={
                "client/src-tauri/tauri.conf.json": '{"productName":"Airhand"}\n',
                "crates/rete-proto/Cargo.toml": 'name = "airhand-proto"\n',
            },
            unresolved=True,
        )
        proc = self.run_script(
            "--root", str(root), "--prd", str(prd), "--check", "--max-samples", "2"
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("OK: rename readiness preflight passed", proc.stdout)
        self.assertIn("--check", proc.stdout)
        self.assertIn("unallowlisted rename-target occurrence(s) remain: 2", proc.stdout)
        self.assertIn("UNRESOLVED", proc.stdout)
        self.assertIn("Frozen strings (must NOT change", proc.stdout)
        self.assertIn("Legacy-allowed accepted gate exceptions", proc.stdout)
        self.assertIn(
            "rename-target occurrences remaining (unallowlisted): 2", proc.stdout
        )

        fail_remaining = self.run_script(
            "--root", str(root), "--prd", str(prd), "--check", "--fail-on-remaining"
        )
        self.assertNotEqual(fail_remaining.returncode, 0)
        self.assertIn("--fail-on-remaining", fail_remaining.stderr)

        fail_unresolved = self.run_script(
            "--root", str(root), "--prd", str(prd), "--check", "--fail-on-unresolved"
        )
        self.assertNotEqual(fail_unresolved.returncode, 0)
        self.assertIn("--fail-on-unresolved", fail_unresolved.stderr)

    def test_check_mode_passes_with_zero_remaining_targets(self) -> None:
        root, prd = self.make_fixture(files={}, unresolved=False)
        proc = self.run_script(
            "--root",
            str(root),
            "--prd",
            str(prd),
            "--check",
            "--fail-on-unresolved",
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("no unallowlisted rename-target occurrences remain", proc.stdout)


class LegacyAllowlistTests(RenameReadinessTestBase):
    def test_allowlisted_legacy_is_excluded_but_unallowlisted_still_reports(self) -> None:
        files = {
            "client/src-tauri/tauri.conf.json": (
                '{"productName":"Rete","identifier":"app.airhand.client"}\n'
            ),
            "client/src-tauri/src/winsvc/mod.rs": (
                'const SERVICE: &str = "Airhand";\n'
                'const QUIT: &str = r"Local\\Airhand.Quit";\n'
            ),
            "server/src/main.rs": (
                'let db = "airhand.db";\n'
                'let env = "AIRHAND_SERVER";\n'
                'let domain = "airhand-approval-v1";\n'
                'let data = "airhand";\n'
            ),
            "src/unallowlisted.rs": (
                'const PRODUCT: &str = "Airhand";\n'
                'const PACKAGE: &str = "airhand-proto";\n'
            ),
        }
        root, prd = self.make_fixture(files=files, unresolved=False)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"], data["errors"])
        categories = data["categories"]
        self.assertEqual(categories["product_name_ui"]["remaining_count"], 1)
        self.assertEqual(categories["product_name_ui"]["legacy_allowed_count"], 2)
        self.assertEqual(categories["rust_packages"]["remaining_count"], 1)
        self.assertEqual(categories["app_ids"]["remaining_count"], 0)
        self.assertEqual(categories["app_ids"]["legacy_allowed_count"], 1)
        self.assertEqual(categories["env_vars"]["remaining_count"], 0)
        self.assertEqual(categories["env_vars"]["legacy_allowed_count"], 1)
        self.assertEqual(categories["server_db"]["remaining_count"], 0)
        self.assertEqual(categories["signing_domains"]["remaining_count"], 0)
        self.assertEqual(categories["internal_identifiers"]["remaining_count"], 0)
        self.assertEqual(categories["internal_identifiers"]["legacy_allowed_count"], 1)
        summary = data["summary"]
        self.assertEqual(summary["rename_target_occurrences_remaining"], 2)
        self.assertEqual(summary["rename_target_files"], 1)
        self.assertEqual(summary["legacy_allowed_occurrences"], 7)
        self.assertEqual(summary["rename_target_categories_with_remaining"], 2)
        self.assertIn("d4-persisted-os", summary["legacy_allowed_by_category"])
        self.assertIn("d1-legacy-app-id", summary["legacy_allowed_by_category"])
        self.assertIn("compat-fallback-code", summary["legacy_allowed_by_category"])
        self.assertIn("legacy-migration", summary["legacy_allowed_by_category"])

        text = self.run_script(
            "--root", str(root), "--prd", str(prd), "--check", "--max-samples", "5"
        )
        self.assertEqual(text.returncode, 0, text.stdout + text.stderr)
        self.assertIn("unallowlisted rename-target occurrence(s) remain: 2", text.stdout)
        self.assertIn("LEGACY-ALLOWED", text.stdout)
        self.assertIn("src/unallowlisted.rs", text.stdout)

        fail_remaining = self.run_script(
            "--root", str(root), "--prd", str(prd), "--check", "--fail-on-remaining"
        )
        self.assertNotEqual(fail_remaining.returncode, 0)
        self.assertIn("FAIL: --fail-on-remaining", fail_remaining.stderr)
        self.assertIn("legacy-allowed excluded", fail_remaining.stderr)

    def test_fail_on_remaining_passes_when_only_allowlisted_legacy_remains(self) -> None:
        files = {
            "client/src-tauri/tauri.conf.json": (
                '{"productName":"Rete","identifier":"app.airhand.client"}\n'
            ),
            "client/src-tauri/src/winsvc/mod.rs": 'const SERVICE: &str = "Airhand";\n',
            "server/src/main.rs": (
                'let db = "airhand.db";\n'
                'let env = "AIRHAND_SERVER";\n'
                'let data = "airhand";\n'
            ),
            "crates/rete-proto/src/lib.rs": (
                'pub const ALPN: &[u8] = b"airhand/1";\n'
            ),
        }
        root, prd = self.make_fixture(files=files, unresolved=False)
        proc, data = self.run_fixture_json(
            root, prd, "--check", "--fail-on-remaining"
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(data["ok"], data["errors"])
        summary = data["summary"]
        self.assertEqual(summary["rename_target_occurrences_remaining"], 0)
        self.assertGreater(summary["legacy_allowed_occurrences"], 0)
        self.assertEqual(summary["frozen_wire_occurrences"], 1)
        self.assertIn(
            "no unallowlisted rename-target occurrences remain",
            self.run_script(
                "--root", str(root), "--prd", str(prd), "--check"
            ).stdout,
        )

    def test_same_legacy_literal_is_path_scoped_by_allowlist(self) -> None:
        files = {
            "client/src-tauri/src/winsvc/mod.rs": 'const X: &str = "Airhand";\n',
            "src/other.rs": 'const X: &str = "Airhand";\n',
        }
        root, _ = self.make_fixture(files=files, unresolved=False)
        categories, scanned_files, _binary, errors = checker.scan_repository(
            root, max_samples=5
        )
        self.assertEqual(errors, [])
        self.assertEqual(scanned_files, 2)
        self.assertEqual(categories["product_name_ui"].remaining_count, 1)
        self.assertEqual(categories["product_name_ui"].legacy_allowed_count, 1)
        remaining_paths = {
            sample.path
            for sample in categories["product_name_ui"].remaining_samples
        }
        legacy_paths = {
            sample.path
            for sample in categories["product_name_ui"].legacy_samples
        }
        self.assertEqual(remaining_paths, {"src/other.rs"})
        self.assertEqual(legacy_paths, {"client/src-tauri/src/winsvc/mod.rs"})


class AppendixValidationTests(RenameReadinessTestBase):
    def test_unresolved_decisions_are_reported(self) -> None:
        root, prd = self.make_fixture(unresolved=True)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        decisions = {item["id"]: item for item in data["decisions"]}
        self.assertEqual(
            {
                "app-id-scheme": "미결",
                "server-db-filename": "미결",
                "audit-path": "미결",
                "internal-identifier-exposure": "노출 여부 확인",
                "build-signing-settings": "미결",
            },
            {key: item["marker"] for key, item in decisions.items()},
        )
        self.assertTrue(all(item["status"] == "unresolved" for item in decisions.values()))
        self.assertEqual(data["summary"]["unresolved_decision_count"], 5)
        self.assertEqual(data["summary"]["unresolved_decision_total"], 5)
        for item in decisions.values():
            self.assertIsNotNone(item["line"])
            self.assertGreater(item["line"], 0)
        text = self.run_script("--root", str(root), "--prd", str(prd), "--check")
        self.assertEqual(text.returncode, 0, text.stdout + text.stderr)
        self.assertIn("5 tracked, 5 unresolved", text.stdout)
        self.assertIn("app-id-scheme", text.stdout)
        self.assertIn("internal-identifier-exposure", text.stdout)

    def test_resolved_decisions_have_no_unresolved_markers(self) -> None:
        root, prd = self.make_fixture(unresolved=False)
        proc, data = self.run_fixture_json(root, prd, "--check", "--fail-on-unresolved")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(all(item["status"] == "resolved" for item in data["decisions"]))
        self.assertTrue(all(item["marker"] is None for item in data["decisions"]))
        self.assertEqual(data["summary"]["unresolved_decision_count"], 0)

    def test_explicit_resolved_markers_are_recognized(self) -> None:
        rows = default_rows(unresolved=False)
        for target in rows:
            current, after, method = rows[target]
            rows[target] = (
                current,
                after,
                f"{method} 결정 완료(2026-12-26, docs/prd/M2-decision-record.md)",
            )
        root, prd = self.make_fixture(rows=rows)
        proc, data = self.run_fixture_json(root, prd, "--check", "--fail-on-unresolved")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        decisions = {item["id"]: item for item in data["decisions"]}
        self.assertTrue(
            all(item["status"] == "resolved" for item in decisions.values()),
            decisions,
        )
        self.assertEqual(data["summary"]["unresolved_decision_count"], 0)
        for item in decisions.values():
            self.assertIn(
                item["resolution_marker"],
                {"M2-decision-record.md", "결정 완료"},
            )
        text = self.run_script("--root", str(root), "--prd", str(prd), "--check")
        self.assertEqual(text.returncode, 0, text.stdout + text.stderr)
        self.assertIn("resolved (marker:", text.stdout)
        self.assertIn("0/5", text.stdout)

    def test_unresolved_marker_takes_precedence_over_resolution_marker(self) -> None:
        rows = default_rows(unresolved=True)
        current, after, method = rows["서버 DB 파일"]
        rows["서버 DB 파일"] = (
            current,
            f"{after} (M2-decision-record.md)",
            f"{method} 결정 완료",
        )
        root, prd = self.make_fixture(rows=rows)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        decisions = {item["id"]: item for item in data["decisions"]}
        self.assertEqual(decisions["server-db-filename"]["status"], "unresolved")
        self.assertEqual(decisions["server-db-filename"]["marker"], "미결")
        self.assertIsNone(decisions["server-db-filename"]["resolution_marker"])
        self.assertEqual(data["summary"]["unresolved_decision_count"], 5)

    def test_partial_decisions_report_only_remaining_markers(self) -> None:
        rows = default_rows(unresolved=True)
        rows["서버 DB 파일"] = ("`airhand.db`", "`rete.db`", "이주 완료")
        root, prd = self.make_fixture(rows=rows)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        unresolved = {
            item["id"] for item in data["decisions"] if item["status"] == "unresolved"
        }
        self.assertEqual(
            {
                "app-id-scheme",
                "audit-path",
                "internal-identifier-exposure",
                "build-signing-settings",
            },
            unresolved,
        )

    def test_missing_row_fails_check(self) -> None:
        rows = default_rows()
        del rows["서버 DB 파일"]
        root, prd = self.make_fixture(rows=rows)
        proc = self.run_script("--root", str(root), "--prd", str(prd), "--check")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("missing appendix E row: 서버 DB 파일", proc.stderr)

        proc_json, data = self.run_fixture_json(root, prd, "--check")
        self.assertNotEqual(proc_json.returncode, 0)
        self.assertFalse(data["ok"])
        self.assertIn("missing appendix E row: 서버 DB 파일", "\n".join(data["errors"]))
        self.assertEqual(data["categories"], {})

    def test_malformed_row_fails_check(self) -> None:
        appendix = render_appendix(default_rows())
        appendix = replace_row_line(
            appendix,
            "서버 DB 파일",
            "| 서버 DB 파일 | `airhand.db` |",
        )
        root, prd = self.make_fixture(appendix_text=appendix)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(data["ok"])
        errors = "\n".join(data["errors"])
        self.assertIn("malformed appendix E row", errors)
        self.assertIn("expected 4 non-empty cells", errors)

    def test_empty_cell_fails_check(self) -> None:
        appendix = render_appendix(default_rows())
        appendix = replace_row_line(
            appendix,
            "환경 변수",
            "| 환경 변수 |  | `RETE_*` | 병행 수용 |",
        )
        root, prd = self.make_fixture(appendix_text=appendix)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("expected 4 non-empty cells", "\n".join(data["errors"]))

    def test_missing_heading_or_bad_header_fails_check(self) -> None:
        no_heading = render_appendix(default_rows()).replace(
            "## 부록 E. 개명 교체 표 (test)", "## 다른 부록"
        )
        root, prd = self.make_fixture(appendix_text=no_heading)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("appendix E heading not found", "\n".join(data["errors"]))

        bad_header = render_appendix(default_rows()).replace(
            "| 대상 | 현재 식별자 (2026-12-23 확인 위치) | 개명 후 값 | 교체 방식 |",
            "| target | current | after | how |",
        )
        root, prd = self.make_fixture(appendix_text=bad_header)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("malformed appendix E table header", "\n".join(data["errors"]))

    def test_frozen_row_must_declare_freeze_marker(self) -> None:
        rows = default_rows()
        rows["프로토콜 ALPN"] = ("`airhand/1`", "`rete/1`", "교체")
        root, prd = self.make_fixture(rows=rows)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("lacks 동결 marker", "\n".join(data["errors"]))

    def test_unmapped_extra_row_fails_check(self) -> None:
        rows = default_rows()
        rows["새 범주"] = ("`airhand-x`", "`rete-x`", "미정")
        root, prd = self.make_fixture(rows=rows)
        proc, data = self.run_fixture_json(root, prd, "--check")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("unmapped appendix E row: '새 범주'", "\n".join(data["errors"]))

    def test_missing_prd_and_missing_root_fail_check(self) -> None:
        root, prd = self.make_fixture()
        missing_root = root.parent / "does-not-exist"
        proc = self.run_script(
            "--root", str(missing_root), "--prd", str(prd), "--check"
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("repository root does not exist", proc.stderr)

        missing_prd = prd.parent / "missing.md"
        proc = self.run_script(
            "--root", str(root), "--prd", str(missing_prd), "--check"
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("cannot read appendix E document", proc.stderr)

    def test_parser_contract_on_checked_in_appendix(self) -> None:
        parsed = checker.parse_appendix_e(PRD)
        self.assertEqual(parsed.errors, [])
        self.assertEqual(len(parsed.rows), 13)
        by_target = {row.normalized_target: row for row in parsed.rows}
        self.assertEqual(by_target["감사 로그 경로"].category, "audit_paths")
        self.assertEqual(by_target["프로토콜 ALPN"].category, "frozen_wire")
        self.assertEqual(by_target["Noise prologue·페어링 문자열"].category, "frozen_wire")
        self.assertEqual(by_target["UI·로케일 문자열"].category, "product_name_ui")
        decisions = checker.detect_decisions(parsed.rows)
        self.assertEqual(len(decisions), 5)
        self.assertTrue(all(decision.status == "resolved" for decision in decisions))
        self.assertTrue(
            all(decision.resolution_marker for decision in decisions),
            decisions,
        )
        self.assertTrue(
            all(decision.marker is None for decision in decisions),
            decisions,
        )


class ClassificationUnitTests(unittest.TestCase):
    def test_longer_frozen_label_wins_over_prefix(self) -> None:
        matches = checker.scan_line(
            'let p = b"airhand e2e 9"; let q = b"airhand control code secret v1";'
        )
        by_text = {match.text: match for match in matches}
        self.assertIn("airhand e2e 9", by_text)
        self.assertIn("airhand control code secret v1", by_text)
        self.assertTrue(
            all(by_text[text].category == "frozen_wire" for text in by_text)
        )

    def test_frozen_span_is_not_double_counted_as_package(self) -> None:
        matches = checker.scan_line('pub const ALPN: &[u8] = b"airhand/1"; // airhand-proto')
        by_text = {match.text: match.category for match in matches}
        self.assertEqual(by_text["airhand/1"], "frozen_wire")
        self.assertEqual(by_text["airhand-proto"], "rust_packages")

    def test_app_id_owns_app_prefix(self) -> None:
        matches = checker.scan_line('format!("app.airhand.single-instance.{}")')
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0].category, "app_ids")
        self.assertEqual(matches[0].text, "app.airhand.single-instance.{}")

    def test_standalone_token_does_not_double_count_neighboring_forms(self) -> None:
        line = (
            'x = "airhand"; p = "airhand-proto"; u = "airhand_foo"; '
            'a = "app.airhand.client"; d = "airhand.db"; '
            'alpn = "airhand/1"; pr = "airhand e2e 9"; '
            'k = "airhand.single-instance.{}"; '
            'c = "airhand-client"; w = "airhandler"; '
            'e = "airhand-client-entitlement-1-a-b"'
        )
        matches = checker.scan_line(line)
        self.assertEqual(
            [
                ("airhand", "internal_identifiers"),
                ("airhand-proto", "rust_packages"),
                ("airhand_foo", "internal_identifiers"),
                ("app.airhand.client", "app_ids"),
                ("airhand.db", "server_db"),
                ("airhand/1", "frozen_wire"),
                ("airhand e2e 9", "frozen_wire"),
                ("airhand.single-instance.{}", "internal_identifiers"),
                ("airhand-client", "rust_packages"),
                ("airhand-client-entitlement-1-a-b", "internal_identifiers"),
            ],
            [(match.text, match.category) for match in matches],
        )


if __name__ == "__main__":
    unittest.main()
