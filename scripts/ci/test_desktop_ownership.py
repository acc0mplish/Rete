"""PRD-697 and PRD-887 desktop executable ownership regression checks."""
import sys
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import collect_build_artifacts as collector  # noqa: E402

ROOT = SCRIPT_DIR.parents[1]
DESKTOP = "client/src-tauri/src/"
HOST = "core.host"
UI_SHELL = "core.ui-shell"
EXECUTABLE_SOURCES = {
    DESKTOP + name
    for name in (
        "main.rs", "desktop_build.rs", "feature_status.rs", "feature_status/stream.rs",
        "windows_readiness.rs",
    )
}
SHARED_LIBRARY_SOURCES = {
    DESKTOP + name for name in ("lib.rs", "status.rs", "status/lock_on_end.rs")
}
SHARED_SOURCES = EXECUTABLE_SOURCES | SHARED_LIBRARY_SOURCES
UI_RESIDUAL = DESKTOP + "window_size.rs"
UI_STATUS_SIBLING = DESKTOP + "status/extra_ui.rs"
UI_SESSION_TOOLS = DESKTOP + "session_tools.rs"


class DesktopOwnershipTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.harness = collector.load_harness(ROOT)
        cls.manifests = cls.harness.load_manifests(cls.harness.default_manifests())
        cls.declared = collector.declaration_owners(cls.manifests)
        oracle = cls.harness.load_oracle(cls.harness.default_oracle())
        cls.cell = next(cell for cell in oracle["cells"] if cell["id"] == "agent-macos")
        cls.tokens = cls.harness.build_token_index(cls.manifests)

    def test_fixture_sources_match_desktop_module_layout(self):
        for path in sorted(SHARED_SOURCES | {UI_RESIDUAL}):
            with self.subTest(path=path):
                self.assertTrue((ROOT / path).is_file())
        main = (ROOT / DESKTOP / "main.rs").read_text(encoding="utf-8")
        feature_status = (ROOT / DESKTOP / "feature_status.rs").read_text(encoding="utf-8")
        library = (ROOT / DESKTOP / "lib.rs").read_text(encoding="utf-8")
        readiness = (ROOT / DESKTOP / "windows_readiness.rs").read_text(encoding="utf-8")
        status = (ROOT / DESKTOP / "status.rs").read_text(encoding="utf-8")
        for module in ("desktop_build", "feature_status", "windows_readiness"):
            self.assertRegex(main, rf"(?m)^mod\s+{module}\s*;")
        self.assertRegex(feature_status, r"(?m)^mod\s+stream\s*;")
        self.assertRegex(main, r"(?m)^\s+windows_readiness::dispatch\s*\(")
        self.assertRegex(readiness, r"(?m)^pub\s+fn\s+dispatch\s*\(")
        self.assertRegex(library, r"(?m)^pub\s+mod\s+status\s*;")
        self.assertRegex(status, r"(?m)^mod\s+lock_on_end\s*;")
        for module in ("window_size", "session_tools"):
            with self.subTest(module=module):
                self.assertRegex(
                    library,
                    r'(?m)^#\s*\[\s*cfg\s*\(\s*not\s*\(\s*feature\s*=\s*"profile-agent"'
                    r'\s*\)\s*\)\s*\]\s*^mod\s+' + module + r'\s*;',
                )

    def test_generated_manifest_declares_concrete_shared_paths(self):
        for module_id, role in ((UI_SHELL, "local"), (HOST, "host"), (HOST, "agent")):
            with self.subTest(module=module_id, role=role):
                paths = self.manifests[module_id]["role_code_paths"][role]
                self.assertLessEqual(SHARED_SOURCES, set(paths))

        desktop_shared = {
            path for path, owners in self.declared.items()
            if path.startswith(DESKTOP) and {HOST, UI_SHELL} <= owners
        }
        self.assertEqual(desktop_shared, SHARED_SOURCES)
        self.assertEqual(self.declared[DESKTOP], {UI_SHELL})

    def test_agent_retains_shared_files_and_rejects_ui_residual(self):
        self.assertIn((HOST, "Agent"), self.harness.unit_set(self.cell["expected_units"]))
        self.assertIn(UI_SHELL, self.cell["excluded_modules"])
        shared_owners = {path: {HOST, UI_SHELL} for path in SHARED_SOURCES}

        if (ROOT / UI_SESSION_TOOLS).is_file():
            self.assertFalse(self.declared.get(UI_SESSION_TOOLS, set()) & {HOST})
            self.assertEqual(
                collector.compiled_declaration_owners({UI_SESSION_TOOLS}, self.declared),
                {DESKTOP: {UI_SHELL}},
            )

        for residual in (None, UI_RESIDUAL, UI_STATUS_SIBLING, UI_SESSION_TOOLS):
            with self.subTest(residual=residual):
                sources = SHARED_SOURCES
                expected_owners = shared_owners
                expected_violations = []
                if residual is not None:
                    sources = sources | {residual}
                    expected_owners = {**shared_owners, DESKTOP: {UI_SHELL}}
                    expected_violations = [{
                        "type": "excluded_artifact",
                        "kind": "string",
                        "name": DESKTOP.rstrip("/"),
                        "owners": [UI_SHELL],
                    }]
                owners = collector.compiled_declaration_owners(sources, self.declared)
                self.assertEqual(owners, expected_owners)
                bundle = {"artifacts": [
                    {"kind": "string", "name": path.rstrip("/"), "content": " ".join(sorted(modules))}
                    for path, modules in sorted(owners.items())
                ]}
                inspection = self.harness.inspect_bundle(
                    self.cell, bundle, self.manifests, self.tokens
                )
                self.assertCountEqual(
                    inspection["shared_retained_classified"],
                    [
                        {
                            "kind": "string",
                            "name": path,
                            "included_owners": [HOST],
                            "excluded_owners": (
                                ["core.controller", UI_SHELL]
                                if path == DESKTOP + "lib.rs"
                                else [UI_SHELL]
                            ),
                        }
                        for path in SHARED_SOURCES
                    ],
                )
                self.assertEqual(inspection["violations"], expected_violations)


if __name__ == "__main__":
    unittest.main()
