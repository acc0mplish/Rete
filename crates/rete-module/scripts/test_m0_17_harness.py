#!/usr/bin/env python3
"""Tests for the M0-17 profile matrix oracle and artifact inspection harness.

Run:
  python3 crates/rete-module/scripts/test_m0_17_harness.py
"""

from __future__ import annotations

import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import m0_17_harness as H  # noqa: E402


def load_inputs():
    repo = H.repo_root()
    oracle = H.load_oracle(H.default_oracle())
    manifests = H.load_manifests(H.default_manifests())
    tokens = H.build_token_index(manifests)
    return repo, oracle, manifests, tokens


def cell_by_id(oracle: dict, cell_id: str) -> dict:
    return next(cell for cell in oracle["cells"] if cell["id"] == cell_id)


def provider_from(oracle: dict, overrides: dict[str, set[tuple[str, str]]] | None = None):
    overrides = overrides or {}

    def provider(cell: dict) -> set[tuple[str, str]]:
        if cell["id"] in overrides:
            return set(overrides[cell["id"]])
        return H.unit_set(cell["expected_units"])

    return provider


def build_bundle(
    cell: dict,
    manifests: dict[str, dict],
    *,
    marker_override: set[tuple[str, str]] | None = None,
    drop_units: set[tuple[str, str]] | None = None,
    extra_artifacts: list[dict] | None = None,
    omit_permissions: set[str] | None = None,
    extra_permissions: set[str] | None = None,
    drop_shared_artifacts: bool = False,
    succeeded: bool = True,
    binary_bytes: int = 4096,
) -> dict:
    expected = H.unit_set(cell["expected_units"])
    if marker_override is not None:
        markers = set(marker_override)
    else:
        markers = expected - (drop_units or set())
    artifacts: list[dict] = [
        {"kind": "symbol", "name": f"{module}@{role}"}
        for module, role in H.unit_list(markers)
    ]
    included_modules = {module for module, _ in markers}
    for module in sorted(included_modules):
        for action in manifests[module].get("actions", []):
            artifacts.append({"kind": "action", "name": action})
    permission_cell = {
        "expected_units": H.unit_list(markers),
        "platforms": cell["platforms"],
    }
    permissions = H.expected_module_permissions(permission_cell, manifests)
    wanted_permissions = (
        (set(permissions) - set(omit_permissions or set()))
        | set(extra_permissions or set())
    )
    for permission in sorted(wanted_permissions):
        artifacts.append({"kind": "permission", "name": permission})
    if "terminal" in included_modules:
        artifacts.extend(
            [
                {"kind": "chunk", "name": "xterm"},
                {"kind": "action", "name": "SetRemoteTerminal"},
                {"kind": "action", "name": "EndTerminal"},
                {"kind": "symbol", "name": "rete_link::host::terminal::TermHost"},
                {"kind": "string", "name": "TerminalView.tsx"},
                {"kind": "string", "name": "host/terminal"},
            ]
        )
    if "media.mic" in included_modules:
        artifacts.extend(
            [
                {"kind": "chunk", "name": "mic-encoder"},
                {"kind": "string", "name": "mic-worklet.ts"},
                {"kind": "string", "name": "host/mic"},
            ]
        )
    if "media.opus" in included_modules and not drop_shared_artifacts:
        artifacts.extend(
            [
                {"kind": "dependency", "name": "opus"},
                {"kind": "symbol", "name": "media.opus::decode"},
            ]
        )
    if "usb.dock" in included_modules and not drop_shared_artifacts:
        artifacts.extend(
            [
                {"kind": "dependency", "name": "rete-dock"},
                {"kind": "string", "name": "host/dock"},
            ]
        )
    if "core.proto" in included_modules:
        # Shared protocol path owned by both core.proto and terminal.
        artifacts.append({"kind": "string", "name": "crates/rete-proto/src/terminal.rs"})
    artifacts.extend(extra_artifacts or [])
    return {
        "build": {"succeeded": succeeded},
        "binary": {"bytes": binary_bytes},
        "artifacts": artifacts,
    }


def run_with_bundles(
    bundles: dict[str, dict],
    *,
    overrides: dict[str, set[tuple[str, str]]] | None = None,
    enforce_gate: bool = False,
    store_repo: Path | None = None,
    provisional: bool = False,
    binding_compile_results: dict[str, object] | None = None,
) -> dict:
    repo, oracle, _, _ = load_inputs()
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for cell_id, bundle in bundles.items():
            (root / f"{cell_id}.json").write_text(json.dumps(bundle), encoding="utf-8")
        return H.run_matrix(
            repo,
            artifacts_root=root,
            seed_provider=provider_from(oracle, overrides),
            enforce_gate=enforce_gate,
            store_repo=store_repo,
            provisional=provisional,
            binding_compile_results=binding_compile_results,
        )


def result_by_id(report: dict, cell_id: str) -> dict:
    return next(cell for cell in report["cells"] if cell["id"] == cell_id)


class OracleTests(unittest.TestCase):
    def test_counts_cells_and_strength(self):
        _, oracle, _, _ = load_inputs()
        self.assertEqual(oracle["counts"], {
            "cells": 19,
            "build_cells": 15,
            "seed_calc_cells": 4,
            "gate_strength_cells": 12,
            "deferred_cells": 7,
        })
        self.assertEqual(oracle["stage"], "M2")
        self.assertEqual(oracle["profile_stages"], {
            "full": "M2",
            "controller": "M2",
            "agent": "M2",
            "relay": "M2",
            "web-console": "M2",
        })
        self.assertEqual(len(oracle["cells"]), 19)
        gate = [cell["id"] for cell in oracle["cells"] if cell["strength"] == "gate"]
        self.assertEqual(len(gate), 12)
        expected_gate = {
            *(f"{profile}-{platform}"
              for profile in ("controller", "agent")
              for platform in ("windows", "macos", "linux")),
            *(f"{test}-{platform}"
              for test in ("test-no-terminal", "test-no-mic")
              for platform in ("windows", "macos", "linux")),
        }
        self.assertEqual(set(gate), expected_gate)
        self.assertTrue(all(
            cell["group"] == "build" for cell in oracle["cells"] if cell["strength"] == "gate"
        ))
        deferred = [cell["id"] for cell in oracle["cells"] if cell["strength"] == "deferred"]
        self.assertEqual(len(deferred), 7)
        self.assertEqual(
            set(deferred),
            {
                "full-windows", "full-macos", "full-linux",
                "controller-android", "controller-ios", "relay-server",
                "web-console-web-server",
            },
        )

    def test_generator_is_independent_and_check_mode_passes(self):
        generator = SCRIPT_DIR / "generate_profile_matrix.py"
        source = generator.read_text(encoding="utf-8")
        self.assertNotIn("manifests.json", source)
        self.assertNotIn("subprocess", source)
        result = subprocess.run(
            [sys.executable, str(generator), "--check"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env={**os.environ, "PYTHONUTF8": "1"},
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK: profile matrix oracle matches PRD-1", result.stdout)

    def test_cell_contract_and_build_definitions(self):
        _, oracle, _, _ = load_inputs()
        ids = {cell["id"] for cell in oracle["cells"]}
        expected_ids = {
            *(f"{profile}-{platform}" for profile in ("full", "controller", "agent")
              for platform in ("windows", "macos", "linux")),
            *(f"{test}-{platform}" for test in ("test-no-terminal", "test-no-mic")
              for platform in ("windows", "macos", "linux")),
            "controller-android",
            "controller-ios",
            "relay-server",
            "web-console-web-server",
        }
        self.assertEqual(ids, expected_ids)
        for cell in oracle["cells"]:
            self.assertIn("build_definition", cell)
            if cell["group"] == "seed_calc":
                self.assertEqual(cell["strength"], "deferred")
            if cell["id"] in {"controller-android", "controller-ios"}:
                self.assertTrue(cell["binding_compile"])
                self.assertTrue(cell["build_definition"]["binding_compile"])
        self.assertEqual(
            cell_by_id(oracle, "relay-server")["expected_units"],
            [
                ["core.link", "Relay"],
                ["core.proto", "Relay"],
                ["server.codes", "Relay"],
                ["server.limits", "Relay"],
                ["server.relay", "Relay"],
            ],
        )
        web = cell_by_id(oracle, "web-console-web-server")
        self.assertIn(["server.web-console", "Server"], web["expected_units"])
        self.assertIn(["console.web", "Local"], web["expected_units"])
        self.assertNotIn(["core.identity", "Controller"], web["expected_units"])
        self.assertNotIn(["core.ui-shell", "Local"], web["expected_units"])

    def test_expected_tables_are_derived_from_prd_rules(self):
        _, oracle, _, _ = load_inputs()
        for platform in ("windows", "macos", "linux"):
            full = cell_by_id(oracle, f"full-{platform}")
            no_terminal = cell_by_id(oracle, f"test-no-terminal-{platform}")
            no_mic = cell_by_id(oracle, f"test-no-mic-{platform}")
            self.assertEqual(
                no_terminal["expected_diff_from_full"],
                [["terminal", "Host"], ["terminal", "Controller"]],
            )
            self.assertEqual(
                no_mic["expected_diff_from_full"],
                [["media.mic", "Host"], ["media.mic", "Controller"]],
            )
            self.assertIn(["media.opus", "Host"], no_mic["expected_units"])
            self.assertIn(["media.opus", "Controller"], no_mic["expected_units"])
            if platform != "macos":
                self.assertIn(["usb.dock", "Host"], no_mic["expected_units"])
            self.assertIn(["media.opus", "Host"], no_mic["shared_retained"])
            if platform != "macos":
                self.assertIn(["usb.dock", "Host"], no_mic["shared_retained"])
            self.assertNotIn(["core.identity", "Host"], no_terminal["shared_retained"])
            self.assertIn(["media.opus", "Host"], no_terminal["shared_retained"])
            self.assertNotIn(["terminal", "Host"], no_terminal["expected_units"])
            self.assertNotIn(["media.mic", "Host"], no_mic["expected_units"])
            self.assertNotIn(["terminal", "Host"], full["excluded_modules"])
            self.assertIn("terminal", no_terminal["excluded_modules"])
            self.assertIn("media.mic", no_mic["excluded_modules"])
        agent = cell_by_id(oracle, "agent-macos")
        self.assertEqual(
            agent["expected_units"],
            [
                ["core.host", "Agent"],
                ["core.identity", "Agent"],
                ["core.link", "Agent"],
                ["core.proto", "Agent"],
                ["terminal", "Agent"],
            ],
        )
        self.assertNotIn("media.audio", {module for module, _ in agent["expected_units"]})
        self.assertNotIn("session.diagnostics", {module for module, _ in agent["expected_units"]})
        controller_android = cell_by_id(oracle, "controller-android")
        self.assertNotIn("system.autostart", {module for module, _ in controller_android["expected_units"]})
        self.assertNotIn("system.update", {module for module, _ in controller_android["expected_units"]})
        self.assertIn(["devices.address-book", "Local"], controller_android["expected_units"])


class SeedCellTests(unittest.TestCase):
    def test_seed_calculation_cells_require_binding_compile_result(self):
        report = run_with_bundles({})
        for cell_id in ("relay-server", "web-console-web-server"):
            result = result_by_id(report, cell_id)
            self.assertEqual(result["verdict"], "pass", cell_id)
            for key in ("1", "2", "3", "4"):
                self.assertEqual(result["criteria"][key]["status"], "pass", (cell_id, key))
        for cell_id in ("controller-android", "controller-ios"):
            result = result_by_id(report, cell_id)
            self.assertEqual(result["verdict"], "not_run", cell_id)
            self.assertEqual(result["criteria"]["1"]["status"], "not_run", cell_id)
            self.assertEqual(result["criteria"]["1"]["binding_compile"], "not_run", cell_id)
            self.assertEqual(result["criteria"]["1"]["seed_calculation"], "pass", cell_id)
            for key in ("2", "3", "4"):
                self.assertEqual(result["criteria"][key]["status"], "pass", (cell_id, key))
            self.assertFalse(result["binding_compile"]["supplied"])
        self.assertEqual(report["summary"]["pass"], 2)
        self.assertEqual(report["summary"]["not_run"], 17)
        self.assertEqual(report["summary"]["gate_fail"], 0)
        self.assertEqual(report["summary"]["gate_not_run"], 12)
        self.assertEqual(report["summary"]["gate_status"], "not_evaluated")

    def test_seed_calculation_cells_pass_with_supplied_binding_compile(self):
        report = run_with_bundles(
            {},
            binding_compile_results={
                "controller-android": {"status": "pass"},
                "controller-ios": {"status": "succeeded"},
            },
        )
        for cell_id in ("controller-android", "controller-ios", "relay-server", "web-console-web-server"):
            result = result_by_id(report, cell_id)
            self.assertEqual(result["verdict"], "pass", cell_id)
            for key in ("1", "2", "3", "4"):
                self.assertEqual(result["criteria"][key]["status"], "pass", (cell_id, key))
        android = result_by_id(report, "controller-android")
        self.assertEqual(android["criteria"]["1"]["binding_compile"], "pass")
        self.assertEqual(android["binding_compile"]["status"], "pass")
        self.assertTrue(android["binding_compile"]["supplied"])
        self.assertEqual(report["summary"]["pass"], 4)
        self.assertEqual(report["summary"]["not_run"], 15)

    def test_seed_calculation_binding_compile_failure_fails_criterion_1(self):
        report = run_with_bundles(
            {},
            binding_compile_results={"controller-android": {"status": "fail"}},
        )
        android = result_by_id(report, "controller-android")
        self.assertEqual(android["criteria"]["1"]["status"], "fail")
        self.assertEqual(android["verdict"], "deferred_fail")
        ios = result_by_id(report, "controller-ios")
        self.assertEqual(ios["criteria"]["1"]["status"], "not_run")
        self.assertEqual(ios["verdict"], "not_run")

    def test_seed_calculation_detects_wrong_and_empty_lists(self):
        _, oracle, _, _ = load_inputs()
        expected = H.unit_set(cell_by_id(oracle, "controller-android")["expected_units"])
        missing = set(list(expected)[1:])
        report = run_with_bundles({}, overrides={"controller-android": missing})
        result = result_by_id(report, "controller-android")
        self.assertEqual(result["criteria"]["2"]["status"], "fail")
        self.assertEqual(result["verdict"], "deferred_fail")

        web_expected = H.unit_set(cell_by_id(oracle, "web-console-web-server")["expected_units"])
        without_opus = {unit for unit in web_expected if unit[0] != "media.opus"}
        report = run_with_bundles({}, overrides={"web-console-web-server": without_opus})
        result = result_by_id(report, "web-console-web-server")
        self.assertEqual(result["criteria"]["4"]["status"], "fail")
        self.assertEqual(
            result["criteria"]["4"]["missing_shared_retained"],
            [["media.opus", "Controller"]],
        )

        with_excluded = set(expected) | {("core.host", "Host")}
        report = run_with_bundles({}, overrides={"controller-android": with_excluded})
        result = result_by_id(report, "controller-android")
        self.assertEqual(result["criteria"]["4"]["status"], "fail")
        self.assertEqual(result["criteria"]["4"]["excluded_present"], [["core.host", "Host"]])

        repo, _, manifests, tokens = load_inputs()
        empty_cell = copy.deepcopy(cell_by_id(oracle, "relay-server"))
        empty_cell["expected_units"] = []
        detail = H.evaluate_cell(
            empty_cell,
            manifests,
            tokens,
            None,
            lambda _cell: set(),
            {},
        )
        self.assertEqual(detail["criteria"]["3"]["status"], "fail")
        self.assertEqual(detail["criteria"]["3"]["detail"], "expected inclusion list is empty")


class BidirectionalArtifactTests(unittest.TestCase):
    def macos_bundles(self, oracle, manifests, **overrides):
        bundles = {}
        for cell_id in ("full-macos", "test-no-terminal-macos", "test-no-mic-macos"):
            cell = cell_by_id(oracle, cell_id)
            bundles[cell_id] = build_bundle(cell, manifests)
        for cell_id, changes in overrides.items():
            cell = cell_by_id(oracle, cell_id)
            kwargs = dict(changes)
            if "extra_artifacts_fn" in kwargs:
                fn = kwargs.pop("extra_artifacts_fn")
                kwargs["extra_artifacts"] = fn(bundles[cell_id]["artifacts"])
            bundles[cell_id] = build_bundle(cell, manifests, **kwargs)
        return bundles

    def test_full_and_test_builds_pass_with_shared_dependencies_retained(self):
        _, oracle, manifests, _ = load_inputs()
        bundles = self.macos_bundles(oracle, manifests)
        # Also exercise Windows so usb.dock retention is checked on a platform that has it.
        bundles["full-windows"] = build_bundle(cell_by_id(oracle, "full-windows"), manifests)
        bundles["test-no-mic-windows"] = build_bundle(
            cell_by_id(oracle, "test-no-mic-windows"), manifests
        )
        report = run_with_bundles(bundles)
        for cell_id in (
            "full-macos",
            "test-no-terminal-macos",
            "test-no-mic-macos",
            "full-windows",
            "test-no-mic-windows",
        ):
            result = result_by_id(report, cell_id)
            self.assertEqual(result["verdict"], "pass", (cell_id, result["criteria"]))
            for key in ("1", "2", "3", "4"):
                self.assertEqual(result["criteria"][key]["status"], "pass", (cell_id, key))
        no_terminal = result_by_id(report, "test-no-terminal-macos")
        self.assertEqual(
            no_terminal["observed_diff_from_full"],
            [["terminal", "Host"], ["terminal", "Controller"]],
        )
        names = {item["name"] for item in no_terminal["criterion_4"]["shared_retained_classified"]}
        self.assertIn("crates/rete-proto/src/terminal.rs", names)
        no_mic = result_by_id(report, "test-no-mic-macos")
        self.assertEqual(
            no_mic["observed_diff_from_full"],
            [["media.mic", "Host"], ["media.mic", "Controller"]],
        )
        self.assertEqual(no_mic["criterion_4"]["violations"], [])
        no_mic_win = result_by_id(report, "test-no-mic-windows")
        self.assertIn(["usb.dock", "Host"], no_mic_win["shared_retained"])
        self.assertNotIn("opus", {item["name"] for item in no_mic_win["criterion_4"]["violations"]})
        self.assertEqual(no_mic_win["criterion_4"]["violations"], [])
        self.assertEqual(report["summary"]["gate_pass"], 3)

    def test_terminal_only_artifact_is_caught_and_shared_path_is_not(self):
        _, oracle, manifests, _ = load_inputs()
        bundles = self.macos_bundles(oracle, manifests)
        bundles["test-no-terminal-macos"] = build_bundle(
            cell_by_id(oracle, "test-no-terminal-macos"),
            manifests,
            extra_artifacts=[{"kind": "action", "name": "SetRemoteTerminal"}],
        )
        report = run_with_bundles(bundles)
        result = result_by_id(report, "test-no-terminal-macos")
        self.assertEqual(result["criteria"]["4"]["status"], "fail")
        self.assertEqual(result["verdict"], "fail")
        violation_names = {
            artifact.get("name", artifact.get("owners"))
            for artifact in result["criterion_4"]["violations"]
        }
        self.assertTrue(any("setremoteterminal" in str(name).lower() for name in violation_names))

    def test_empty_agent_terminal_boundary_does_not_satisfy_positive_checks(self):
        _, oracle, manifests, _ = load_inputs()
        cell = cell_by_id(oracle, "agent-macos")
        expected = H.unit_set(cell["expected_units"])
        markers = expected - {("terminal", "Agent")}
        bundle = build_bundle(cell, manifests, marker_override=markers)
        # A lightweight route entry chunk mounts the boundary but carries no
        # terminal implementation source; it must not count as positive
        # evidence for the missing terminal unit.
        bundle["artifacts"].append({
            "kind": "chunk",
            "name": "terminal-agent.js",
            "content": "module:terminal entry:client/src/modules/entries/terminal-agent.tsx",
        })
        report = run_with_bundles({"agent-macos": bundle})
        result = result_by_id(report, "agent-macos")
        self.assertEqual(result["criteria"]["2"]["status"], "fail")
        self.assertEqual(result["criteria"]["3"]["status"], "fail")
        self.assertIn(["terminal", "Agent"], result["criteria"]["2"]["missing"])
        self.assertIn(["terminal", "Agent"], result["criteria"]["3"]["missing_positive_units"])
        self.assertNotIn(["terminal", "Agent"], result["observed_units"])

    def test_mic_only_artifact_is_caught(self):
        _, oracle, manifests, _ = load_inputs()
        bundles = self.macos_bundles(oracle, manifests)
        bundles["test-no-mic-macos"] = build_bundle(
            cell_by_id(oracle, "test-no-mic-macos"),
            manifests,
            extra_artifacts=[{"kind": "chunk", "name": "mic-encoder"}],
        )
        report = run_with_bundles(bundles)
        result = result_by_id(report, "test-no-mic-macos")
        self.assertEqual(result["criteria"]["4"]["status"], "fail")
        self.assertEqual(result["verdict"], "fail")
        self.assertTrue(any(
            violation.get("type") == "excluded_artifact"
            and "media.mic" in violation.get("owners", [])
            for violation in result["criterion_4"]["violations"]
        ))

    def test_clipboard_files_artifacts_follow_existing_test_builds_and_shared_classification(self):
        _, oracle, manifests, tokens = load_inputs()
        test_builds = [cell["id"] for cell in oracle["cells"] if cell.get("exclusion")]
        self.assertEqual(len(test_builds), 6)
        self.assertFalse(any("clipboard" in cell_id for cell_id in test_builds))
        test_cell = cell_by_id(oracle, "test-no-terminal-macos")
        test_units = H.unit_set(test_cell["expected_units"])
        self.assertIn(("clipboard.files", "Host"), test_units)
        self.assertIn(("clipboard.files", "Controller"), test_units)

        clipboard_chunk = {
            "kind": "chunk",
            "name": "module-clipboard-files",
            "content": "module:clipboard.files entry:client/src/modules/entries/clipboard-files.tsx",
        }
        shared_proto = {
            "kind": "symbol",
            "name": "crates/rete-proto/src/files.rs",
            "content": "crates/rete-proto/src/files.rs",
        }

        # Existing test builds keep clipboard.files: its chunk and the shared
        # proto path are included, not excluded artifacts.
        test_bundle = build_bundle(test_cell, manifests, extra_artifacts=[clipboard_chunk, shared_proto])
        test_inspection = H.inspect_bundle(test_cell, test_bundle, manifests, tokens)
        self.assertEqual(test_inspection["violations"], [])

        # Agent cells exclude clipboard.files. Its exclusive chunk is flagged,
        # while crates/rete-proto/src/files.rs stays classified as shared
        # with the included core.proto unit.
        agent_cell = cell_by_id(oracle, "agent-macos")
        self.assertIn("clipboard.files", agent_cell["excluded_modules"])
        agent_bundle = build_bundle(agent_cell, manifests, extra_artifacts=[clipboard_chunk, shared_proto])
        agent_inspection = H.inspect_bundle(agent_cell, agent_bundle, manifests, tokens)
        self.assertTrue(any(
            violation.get("type") == "excluded_artifact"
            and violation.get("name") == "module-clipboard-files"
            and "clipboard.files" in violation.get("owners", [])
            for violation in agent_inspection["violations"]
        ))
        self.assertFalse(any(
            "crates/rete-proto/src/files.rs" == violation.get("name")
            for violation in agent_inspection["violations"]
        ))
        classified = {
            item["name"]: item
            for item in agent_inspection["shared_retained_classified"]
        }
        shared = classified["crates/rete-proto/src/files.rs"]
        self.assertIn("clipboard.files", shared["excluded_owners"])
        self.assertIn("core.proto", shared["included_owners"])

    def test_shared_dependency_removed_fails_but_present_dependency_is_not_flagged(self):
        _, oracle, manifests, _ = load_inputs()
        bundles = self.macos_bundles(oracle, manifests)
        bundles["test-no-mic-windows"] = build_bundle(
            cell_by_id(oracle, "test-no-mic-windows"), manifests, drop_shared_artifacts=False
        )
        bundles["full-windows"] = build_bundle(cell_by_id(oracle, "full-windows"), manifests)
        report = run_with_bundles(bundles)
        ok = result_by_id(report, "test-no-mic-windows")
        self.assertEqual(ok["criteria"]["4"]["status"], "pass")
        self.assertFalse(any(
            violation.get("type") == "excluded_artifact"
            and set(violation.get("owners", [])) & {"media.opus", "usb.dock"}
            for violation in ok["criterion_4"]["violations"]
        ))
        drop = {
            ("media.opus", "Host"),
            ("media.opus", "Controller"),
            ("usb.dock", "Host"),
        }
        bundles = self.macos_bundles(oracle, manifests)
        bundles["full-windows"] = build_bundle(cell_by_id(oracle, "full-windows"), manifests)
        bundles["test-no-mic-windows"] = build_bundle(
            cell_by_id(oracle, "test-no-mic-windows"),
            manifests,
            drop_units=drop,
        )
        report = run_with_bundles(bundles)
        missing = result_by_id(report, "test-no-mic-windows")
        self.assertEqual(missing["criteria"]["4"]["status"], "fail")
        types = {violation["type"] for violation in missing["criterion_4"]["violations"]}
        self.assertIn("shared_dependency_missing", types)
        self.assertEqual(missing["verdict"], "fail")

    def test_empty_binary_and_repeated_full_build_are_rejected(self):
        _, oracle, manifests, _ = load_inputs()
        bundles = self.macos_bundles(oracle, manifests)
        bundles["test-no-mic-macos"] = {
            "build": {"succeeded": True},
            "binary": {"bytes": 0},
            "artifacts": [],
        }
        report = run_with_bundles(bundles)
        empty = result_by_id(report, "test-no-mic-macos")
        self.assertEqual(empty["criteria"]["3"]["status"], "fail")
        self.assertEqual(empty["verdict"], "fail")

        full_units = H.unit_set(cell_by_id(oracle, "full-macos")["expected_units"])
        bundles = self.macos_bundles(oracle, manifests)
        bundles["test-no-terminal-macos"] = build_bundle(
            cell_by_id(oracle, "test-no-terminal-macos"),
            manifests,
            marker_override=full_units,
        )
        report = run_with_bundles(bundles)
        repeated = result_by_id(report, "test-no-terminal-macos")
        self.assertEqual(repeated["criteria"]["2"]["status"], "fail")
        self.assertEqual(repeated["observed_diff_from_full"], [])
        self.assertEqual(repeated["verdict"], "fail")

    def test_test_no_mic_permissions_follow_included_units_on_all_desktop_platforms(self):
        _, oracle, manifests, _ = load_inputs()
        for platform in ("macos", "windows", "linux"):
            cell = cell_by_id(oracle, f"test-no-mic-{platform}")
            self.assertNotIn("excluded_store_permissions", cell)
            module_permissions = H.expected_module_permissions(cell, manifests)
            self.assertIn("Microphone", module_permissions)
            if platform == "macos":
                self.assertIn("Microphone", H.expected_store_permissions(cell, manifests))
            else:
                self.assertEqual(H.expected_store_permissions(cell, manifests), {})
            bundles = {
                f"full-{platform}": build_bundle(cell_by_id(oracle, f"full-{platform}"), manifests),
                f"test-no-mic-{platform}": build_bundle(cell, manifests),
            }
            report = run_with_bundles(bundles)
            result = result_by_id(report, f"test-no-mic-{platform}")
            self.assertEqual(result["verdict"], "pass", (platform, result["criteria"]))
            self.assertEqual(result["criteria"]["4"]["status"], "pass")
            self.assertIn(
                "Microphone",
                result["criterion_4"]["store_permissions"]["actual"],
                platform,
            )

            bundles[f"test-no-mic-{platform}"] = build_bundle(
                cell, manifests, omit_permissions={"Microphone"}
            )
            report = run_with_bundles(bundles)
            missing = result_by_id(report, f"test-no-mic-{platform}")
            self.assertEqual(missing["criteria"]["4"]["status"], "fail", platform)
            self.assertTrue(any(
                violation["type"] == "store_permission_missing"
                and violation["permission"] == "Microphone"
                for violation in missing["criterion_4"]["violations"]
            ), platform)

    def test_store_permissions_compare_and_deferred_strength_is_recorded(self):
        _, oracle, manifests, _ = load_inputs()
        # full-macos must keep microphone permission.
        bundles = self.macos_bundles(oracle, manifests)
        bundles["full-macos"] = build_bundle(
            cell_by_id(oracle, "full-macos"),
            manifests,
            omit_permissions={"Microphone"},
        )
        report = run_with_bundles(bundles)
        missing = result_by_id(report, "full-macos")
        self.assertEqual(missing["criteria"]["4"]["status"], "fail")
        self.assertTrue(any(
            violation["type"] == "store_permission_missing"
            and violation["permission"] == "Microphone"
            for violation in missing["criterion_4"]["violations"]
        ))

        self.assertEqual(missing["verdict"], "deferred_fail")
        self.assertFalse(missing["blocking"])

        bundles = self.macos_bundles(oracle, manifests)
        bundles["controller-macos"] = build_bundle(
            cell_by_id(oracle, "controller-macos"), manifests
        )
        report = run_with_bundles(bundles)
        controller = result_by_id(report, "controller-macos")
        self.assertEqual(controller["verdict"], "pass", controller["criteria"])
        self.assertTrue(controller["blocking"])

        bundles["controller-macos"] = build_bundle(
            cell_by_id(oracle, "controller-macos"),
            manifests,
            extra_permissions={"ScreenCapture"},
        )
        report = run_with_bundles(bundles)
        controller = result_by_id(report, "controller-macos")
        self.assertEqual(controller["criteria"]["4"]["status"], "fail")
        self.assertEqual(controller["verdict"], "fail")
        self.assertTrue(controller["blocking"])

    def test_repo_store_manifest_comparison_matches_profile_plists(self):
        repo, oracle, manifests, _ = load_inputs()
        bundles = self.macos_bundles(oracle, manifests)
        bundles["controller-macos"] = build_bundle(
            cell_by_id(oracle, "controller-macos"), manifests
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for cell_id, bundle in bundles.items():
                (root / f"{cell_id}.json").write_text(json.dumps(bundle), encoding="utf-8")
            report = H.run_matrix(
                repo,
                artifacts_root=root,
                seed_provider=provider_from(oracle),
                store_repo=repo,
            )
        full = result_by_id(report, "full-macos")
        self.assertEqual(full["criterion_4"]["store_permissions"]["repo_manifests"]["extra"], [])
        controller = result_by_id(report, "controller-macos")
        repo_store = controller["criterion_4"]["store_permissions"]["repo_manifests"]
        self.assertEqual(repo_store["extra"], [])
        self.assertEqual(repo_store["missing"], [])
        self.assertEqual(controller["verdict"], "pass")
        self.assertTrue(controller["blocking"])

    def test_repo_store_permissions_read_profile_plist(self):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            plist_dir = repo / "client" / "src-tauri"
            plist_dir.mkdir(parents=True)
            (plist_dir / "Info.plist").write_text(
                "<plist><dict><key>LSUIElement</key><true/></dict></plist>",
                encoding="utf-8",
            )
            (plist_dir / "Info.full.plist").write_text(
                "<plist><dict>"
                "<key>NSMicrophoneUsageDescription</key><string>mic</string>"
                "<key>NSCameraUsageDescription</key><string>camera</string>"
                "<key>NSScreenCaptureUsageDescription</key><string>screen</string>"
                "</dict></plist>",
                encoding="utf-8",
            )
            (plist_dir / "Info.controller.plist").write_text(
                "<plist><dict>"
                "<key>NSMicrophoneUsageDescription</key><string>mic</string>"
                "<key>NSCameraUsageDescription</key><string>camera</string>"
                "</dict></plist>",
                encoding="utf-8",
            )
            (plist_dir / "Info.agent.plist").write_text(
                "<plist><dict/></plist>",
                encoding="utf-8",
            )
            self.assertEqual(
                sorted(H.parse_repo_store_permissions(repo, ["Macos"], "full") or {}),
                ["Camera", "Microphone", "ScreenCapture"],
            )
            self.assertEqual(
                sorted(H.parse_repo_store_permissions(repo, ["Macos"], "controller") or {}),
                ["Camera", "Microphone"],
            )
            self.assertEqual(
                H.parse_repo_store_permissions(repo, ["Macos"], "agent"),
                {},
            )

    def test_action_string_check_and_enforce_gate(self):
        _, oracle, manifests, _ = load_inputs()
        bundles = self.macos_bundles(oracle, manifests)
        report = run_with_bundles(bundles, enforce_gate=True)
        self.assertFalse(report["enforce_gate"]["ok"])
        self.assertEqual(
            sorted(report["enforce_gate"]["failures"]),
            sorted([
                "agent-linux",
                "agent-macos",
                "agent-windows",
                "controller-linux",
                "controller-macos",
                "controller-windows",
                "test-no-mic-linux",
                "test-no-mic-windows",
                "test-no-terminal-linux",
                "test-no-terminal-windows",
            ]),
        )
        bundles = {
            f"{profile}-{platform}": build_bundle(
                cell_by_id(oracle, f"{profile}-{platform}"), manifests
            )
            for profile in ("full", "controller", "agent")
            for platform in ("windows", "macos", "linux")
        }
        bundles.update({
            f"{test}-{platform}": build_bundle(
                cell_by_id(oracle, f"{test}-{platform}"), manifests
            )
            for test in ("test-no-terminal", "test-no-mic")
            for platform in ("windows", "macos", "linux")
        })
        report = run_with_bundles(bundles, enforce_gate=True)
        self.assertTrue(report["enforce_gate"]["ok"], report["enforce_gate"])
        # Restore a terminal action string in a gate build: blocking failure.
        bundles["test-no-terminal-linux"] = build_bundle(
            cell_by_id(oracle, "test-no-terminal-linux"),
            manifests,
            extra_artifacts=[{"kind": "string", "name": "SetRemoteTerminal"}],
        )
        report = run_with_bundles(bundles, enforce_gate=True)
        self.assertFalse(report["enforce_gate"]["ok"])
        self.assertEqual(report["enforce_gate"]["failures"], ["test-no-terminal-linux"])


class PilotTargetTests(unittest.TestCase):
    def test_m0_20_targets_match_the_frozen_test_build_cells(self):
        _, oracle, manifests, _ = load_inputs()
        targets = H.load_pilot_targets()
        self.assertEqual(sorted(targets), ["test-no-mic", "test-no-terminal"])
        self.assertEqual(H.pilot_target_problems(oracle, targets, manifests), [])
        terminal = targets["test-no-terminal"]
        self.assertEqual(terminal["module"], "terminal")
        self.assertIn("xterm", terminal["exclusive"]["chunks"])
        self.assertIn("crates/rete-link/src/host/terminal.rs", terminal["exclusive"]["code_paths"])
        self.assertIn("SetRemoteTerminal", terminal["exclusive"]["actions"])
        mic = targets["test-no-mic"]
        self.assertEqual(mic["module"], "media.mic")
        self.assertIn("media.opus", mic["shared_retained"]["modules"])
        self.assertIn("usb.dock", mic["shared_retained"]["modules"])
        self.assertEqual(mic["exclusive"]["permissions"], [])
        self.assertEqual(mic["shared_retained"]["permissions"][0]["permission"], "Microphone")

    def test_m0_20_target_tampering_is_detected(self):
        _, oracle, manifests, _ = load_inputs()
        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-mic"]["cargo"]["features"] = ["profile-full", "test-no-terminal"]
        problems = H.pilot_target_problems(oracle, targets, manifests)
        self.assertTrue(any("build features" in problem for problem in problems), problems)

        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-terminal"]["exclusive"]["actions"] = ["NotOwnedAction"]
        problems = H.pilot_target_problems(oracle, targets, manifests)
        self.assertTrue(any("NotOwnedAction" in problem for problem in problems), problems)

        oracle_copy = copy.deepcopy(oracle)
        cell = cell_by_id(oracle_copy, "test-no-terminal-linux")
        cell["excluded_units"] = [["terminal", "Host"]]
        problems = H.pilot_target_problems(oracle_copy, H.load_pilot_targets(), manifests)
        self.assertTrue(any("test-no-terminal-linux" in problem for problem in problems), problems)

    def test_m0_20_rust_table_and_target_list_are_equal(self):
        _, oracle, manifests, _ = load_inputs()
        rust = H.load_rust_pilot_targets()
        targets = H.load_pilot_targets()
        self.assertEqual(rust, targets)
        self.assertEqual(H.pilot_target_problems(oracle, targets, manifests, rust_targets=rust), [])

    def test_m0_20_string_and_pattern_tampering_is_detected(self):
        _, oracle, manifests, _ = load_inputs()
        for bad_string in ("MicCapture", "MicEncoder", "Microphone"):
            targets = copy.deepcopy(H.load_pilot_targets())
            targets["test-no-mic"]["exclusive"]["strings"].append(bad_string)
            problems = H.pilot_target_problems(oracle, targets, manifests)
            self.assertTrue(
                any(bad_string in problem for problem in problems),
                (bad_string, problems),
            ), bad_string

        # Semantic checks still catch permission/registry/pattern violations
        # when the Rust table is tampered in the same way as the JSON.
        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-mic"]["exclusive"]["strings"] = ["Microphone"]
        self.assertTrue(any(
            "retained in generated moduleRegistry metadata" in problem
            for problem in H.pilot_target_problems(oracle, targets, manifests, rust_targets=targets)
        ))

        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-mic"]["exclusive"]["file_patterns"] = ["mic-encoder.ts"]
        self.assertTrue(any(
            "invalid exclusive.file_patterns entry" in problem
            for problem in H.pilot_target_problems(oracle, targets, manifests, rust_targets=targets)
        ))

        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-mic"]["shared_retained"]["permissions"] = []
        self.assertTrue(any(
            "missing shared_retained.permissions" in problem
            for problem in H.pilot_target_problems(oracle, targets, manifests, rust_targets=targets)
        ))

    def test_m0_20_permission_tampering_is_detected(self):
        _, oracle, manifests, _ = load_inputs()
        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-mic"]["exclusive"]["permissions"] = ["Microphone"]
        problems = H.pilot_target_problems(oracle, targets, manifests)
        self.assertTrue(any("exclusive.permissions" in problem for problem in problems), problems)
        problems = H.pilot_target_problems(oracle, targets, manifests, rust_targets=targets)
        self.assertTrue(any("exclusive.permissions" in problem for problem in problems), problems)
        self.assertTrue(any("Microphone" in problem for problem in problems), problems)

        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-mic"]["shared_retained"]["permissions"][0]["shared_with"] = ["terminal"]
        problems = H.pilot_target_problems(oracle, targets, manifests, rust_targets=targets)
        self.assertTrue(any("owners" in problem for problem in problems), problems)

        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-terminal"]["m1_deferred"]["commands"] = []
        problems = H.pilot_target_problems(oracle, targets, manifests, rust_targets=targets)
        self.assertTrue(
            any("unclassified manifest commands" in problem for problem in problems),
            problems,
        )

        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-terminal"]["exclusive"]["commands"] = ["read_terminal"]
        targets["test-no-terminal"]["m1_deferred"]["commands"] = []
        problems = H.pilot_target_problems(oracle, targets, manifests, rust_targets=targets)
        self.assertFalse(
            any("unclassified manifest commands" in problem for problem in problems),
            problems,
        )
        problems = H.pilot_target_problems(oracle, targets, manifests)
        self.assertTrue(any("commands" in problem for problem in problems), problems)

    def test_m0_20_target_mismatch_fails_gate_cells(self):
        _, oracle, manifests, _ = load_inputs()
        bundles = {
            "full-windows": build_bundle(cell_by_id(oracle, "full-windows"), manifests),
            "full-macos": build_bundle(cell_by_id(oracle, "full-macos"), manifests),
            "full-linux": build_bundle(cell_by_id(oracle, "full-linux"), manifests),
        }
        for feature in ("test-no-terminal", "test-no-mic"):
            for platform in ("windows", "macos", "linux"):
                bundles[f"{feature}-{platform}"] = build_bundle(
                    cell_by_id(oracle, f"{feature}-{platform}"), manifests
                )
        targets = copy.deepcopy(H.load_pilot_targets())
        targets["test-no-mic"]["cargo"]["features"] = ["profile-full", "test-no-terminal"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for cell_id, bundle in bundles.items():
                (root / f"{cell_id}.json").write_text(json.dumps(bundle), encoding="utf-8")
            target_path = root / "pilot-targets.json"
            target_path.write_text(json.dumps({"test_builds": targets}), encoding="utf-8")
            repo, _, _, _ = load_inputs()
            report = H.run_matrix(
                repo,
                artifacts_root=root,
                seed_provider=provider_from(oracle),
                pilot_targets_path=target_path,
            )
        self.assertFalse(report["pilot_targets"]["ok"])
        for feature in ("test-no-terminal", "test-no-mic"):
            for platform in ("windows", "macos", "linux"):
                result = result_by_id(report, f"{feature}-{platform}")
                self.assertEqual(result["criteria"]["4"]["status"], "fail")
                self.assertEqual(result["verdict"], "fail")
                self.assertEqual(
                    result["criteria"]["4"]["detail"], "M0-20 pilot target list mismatch"
                )


class ProvisionalRecordTests(unittest.TestCase):
    def test_provisional_record_is_explicitly_not_gate_evidence(self):
        record = H.repo_root() / "crates" / "rete-module" / "reports" / "m0-17-provisional-matrix.json"
        self.assertTrue(record.exists(), record)
        report = json.loads(record.read_text(encoding="utf-8"))
        self.assertTrue(report["provisional"])
        self.assertEqual(report["evidence_status"], "provisional_not_gate_evidence")
        self.assertIn("M0-19", report["evidence_reason"])
        self.assertIn("M0-21", report["evidence_reason"])
        self.assertIn("PROVISIONAL / NOT GATE EVIDENCE", report["note"])
        self.assertIn("M0-19", report["note"])
        self.assertIn("M0-21", report["note"])
        gate_evidence = report["gate_evidence"]
        self.assertEqual(gate_evidence["status"], "provisional_not_gate_evidence")
        self.assertEqual(gate_evidence["gate_status"], "not_evaluated")
        self.assertEqual(gate_evidence["gate_cells_pass"], 0)
        self.assertEqual(gate_evidence["gate_cells_fail"], 0)
        self.assertEqual(gate_evidence["gate_cells_not_run"], 12)
        self.assertEqual(gate_evidence["final_execution_owner"], "M0-19")
        self.assertEqual(gate_evidence["gate_evidence_owner"], "M0-21")
        self.assertEqual(len(report["cells"]), 19)
        self.assertEqual(report["summary"]["cells"], 19)
        self.assertEqual(report["summary"]["pass"], 2)
        self.assertEqual(report["summary"]["not_run"], 17)
        self.assertEqual(report["summary"]["gate_pass"], 0)
        self.assertEqual(report["summary"]["gate_fail"], 0)
        self.assertEqual(report["summary"]["gate_not_run"], 12)
        self.assertEqual(report["summary"]["gate_status"], "not_evaluated")
        self.assertEqual(report["counts"]["gate_strength_cells"], 12)
        for cell in report["cells"]:
            self.assertIn("strength", cell)
            self.assertIn("verdict", cell)
            self.assertEqual(cell["evidence_status"], "provisional_not_gate_evidence")
            self.assertFalse(cell["counts_as_gate_pass"])
            for key in ("1", "2", "3", "4"):
                self.assertIn(cell["criteria"][key]["status"], {"pass", "fail", "not_run"})
        for cell_id in ("relay-server", "web-console-web-server"):
            cell = next(cell for cell in report["cells"] if cell["id"] == cell_id)
            self.assertEqual(cell["verdict"], "pass")
            for key in ("1", "2", "3", "4"):
                self.assertEqual(cell["criteria"][key]["status"], "pass")
        for cell_id in ("controller-android", "controller-ios"):
            cell = next(cell for cell in report["cells"] if cell["id"] == cell_id)
            self.assertEqual(cell["verdict"], "not_run")
            self.assertEqual(cell["criteria"]["1"]["status"], "not_run")
            self.assertEqual(cell["criteria"]["1"]["binding_compile"], "not_run")
            for key in ("2", "3", "4"):
                self.assertEqual(cell["criteria"][key]["status"], "pass")
        for cell in report["cells"]:
            if cell["group"] == "build":
                self.assertEqual(cell["verdict"], "not_run")
                for key in ("1", "2", "3", "4"):
                    self.assertEqual(cell["criteria"][key]["status"], "not_run")
                self.assertEqual(cell["seed_precheck"]["status"], "pass")


if __name__ == "__main__":
    unittest.main(verbosity=2)
