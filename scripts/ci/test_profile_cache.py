#!/usr/bin/env python3
"""Focused checks for the approved Windows profile-matrix dependency cache."""

from pathlib import Path
import re
import unittest

WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/ci.yml"
CACHE_USES = "Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0"
SCOPE = "matrix.runner_os == 'windows' && matrix.platform_group == 'build'"
KEY_HASH = "${{ hashFiles('client/src-tauri/Cargo.lock', 'client/src-tauri/Cargo.toml', 'crates/**/Cargo.toml') }}"
SAVE_IF = "${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}"
REPO = "org/rete"
_PR = {"github.event_name": "pull_request", "github.repository": REPO}


def _profile_steps(text):
    lines = text.splitlines()
    start = next(i for i, line in enumerate(lines) if line.rstrip() == "  profile-matrix:")
    end = next((i for i in range(start + 1, len(lines))
                if re.match(r"^  [A-Za-z0-9_-]+:\s*$", lines[i])), len(lines))
    job = lines[start:end]
    starts = [i for i, line in enumerate(job) if line.startswith("      - ")]
    return [["        " + job[s][8:]] + job[s + 1:starts[n + 1] if n + 1 < len(starts) else len(job)]
            for n, s in enumerate(starts)]


def _field(step, name):
    marker = f"        {name}:"
    for i, line in enumerate(step):
        if not line.startswith(marker):
            continue
        value = line[len(marker):].strip()
        if value != "|":
            return value
        body = []
        for nested in step[i + 1:]:
            if nested.strip() and len(nested) - len(nested.lstrip()) <= 8:
                break
            body.append(nested[10:] if nested.strip() else "")
        return "\n".join(body)
    return None


def _inputs(step):
    start = step.index("        with:")
    inputs = {}
    for line in step[start + 1:]:
        if not line.startswith("          "):
            break
        key, value = line.strip().split(":", 1)
        inputs[key] = value.strip()
    return inputs


def _only(steps, field, value):
    hits = [i for i, step in enumerate(steps) if (_field(step, field) or "").startswith(value)]
    if len(hits) != 1:
        raise AssertionError(f"expected one {field}={value!r}, got {hits}")
    return hits[0]


def _eval_save_if(expression, context):
    body = expression.strip().removeprefix("${{").removesuffix("}}").strip()
    parts = [part.strip() for part in body.split("||")]
    first = re.fullmatch(r"([A-Za-z0-9_.]+)\s*!=\s*'([^']+)'", parts[0]) if len(parts) == 2 else None
    second = re.fullmatch(r"([A-Za-z0-9_.]+)\s*==\s*([A-Za-z0-9_.]+)", parts[1]) if len(parts) == 2 else None
    if not first or not second or first.group(2) != "pull_request":
        raise AssertionError(f"unexpected save-if expression: {body!r}")
    if context[first.group(1)] != first.group(2):
        return True
    lhs, rhs = second.groups()
    if lhs not in context or rhs not in context:
        raise AssertionError(f"missing save-if context: {lhs}, {rhs}")
    return context[lhs] == context[rhs]


class ProfileCacheTest(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding="utf-8")
        self.steps = _profile_steps(self.text)
        caches = [i for i, step in enumerate(self.steps) if (_field(step, "uses") or "").startswith("Swatinem/rust-cache@")]
        self.assertEqual(len(caches), 1)
        self.cache_index = caches[0]
        self.cache = self.steps[self.cache_index]

    def test_pin_scope_hash_and_exclusions(self):
        self.assertEqual(_field(self.cache, "uses"), CACHE_USES)
        self.assertEqual(" ".join((_field(self.cache, "if") or "").split()), SCOPE)
        inputs = _inputs(self.cache)
        self.assertEqual(inputs.get("workspaces"), "client/src-tauri -> target")
        for key in ("cache-workspace-crates", "cache-bin", "cache-on-failure"):
            self.assertEqual(inputs.get(key), "false")
        self.assertNotEqual(inputs.get("cache-all-crates"), "true")
        key = " ".join(inputs.get("key", "").split())
        for part in ("${{ matrix.cell }}", "${{ runner.arch }}", KEY_HASH):
            self.assertIn(part, key)

    def test_save_if_literal_exact(self):
        inputs = _inputs(self.cache)
        self.assertEqual(inputs.get("save-if"), SAVE_IF)
        self.assertIn("'pull_request'", SAVE_IF)

    def test_save_if_trusted_events_and_short_circuit(self):
        inputs = _inputs(self.cache)
        save_if = "".join((inputs.get("save-if") or "").split())
        self.assertEqual(save_if, "".join(SAVE_IF.split()))
        for label, context, expected in (
            ("push", {"github.event_name": "push"}, True),
            ("workflow_dispatch", {"github.event_name": "workflow_dispatch"}, True),
            ("same repo PR", {**_PR, "github.event.pull_request.head.repo.full_name": REPO}, True),
            ("fork PR", {**_PR, "github.event.pull_request.head.repo.full_name": "fork/rete"}, False),
            ("same org other repo PR", {**_PR, "github.event.pull_request.head.repo.full_name": "org/rete-fork"}, False),
        ):
            with self.subTest(label):
                self.assertIs(_eval_save_if(save_if, context), expected)
        with self.assertRaisesRegex(AssertionError, "head.repo.full_name"):
            _eval_save_if(save_if, _PR)
        self.assertNotIn("secrets.", "\n".join(self.cache))
        self.assertIsNone(_field(self.cache, "permissions"))
        self.assertNotIn("token", inputs)
        self.assertIn("permissions:\n  contents: read\n  actions: read\n", self.text)

    def test_no_result_cache_cleanup_and_upload_order(self):
        extra = [(_field(step, "uses") or "") for i, step in enumerate(self.steps)
                 if i != self.cache_index and (_field(step, "uses") or "").startswith("actions/cache")]
        self.assertEqual(extra, [])
        for value in ("ci-artifacts", "result.json"):
            self.assertNotIn(value, "\n".join(self.cache))
        cleanup = _only(self.steps, "name", "Clear restored local Cargo outputs")
        self.assertEqual(" ".join((_field(self.steps[cleanup], "if") or "").split()), SCOPE)
        run = _field(self.steps[cleanup], "run") or ""
        self.assertIn("client/src-tauri/target", run)
        self.assertIn(
            'package="$(python3 -c \'import pathlib,tomllib; '
            'print(tomllib.loads(pathlib.Path("client/src-tauri/Cargo.toml")'
            '.read_text(encoding="utf-8"))["package"]["name"], end="")\')"',
            run,
        )
        self.assertIn('[[ "$package" =~ ^[a-zA-Z0-9_-]+$ ]] || exit 1', run)
        for pattern in (
            '-name "${package}"',
            '-name "${package}.exe"',
            '-name "${package}.d"',
            '-name "${package}.pdb"',
            '-name "${package}_lib*"',
            '-name "lib${package}*"',
            '-name "${package}-*"',
            '-name "${package}_*"',
        ):
            self.assertIn(pattern, run)
        self.assertNotIn("'rete'", run)
        self.assertNotIn('"rete"', run)
        self.assertNotIn("ci-artifacts", run)
        self.assertGreater(cleanup, self.cache_index)
        upload = _only(self.steps, "name", "Upload cell artifact and timing")
        self.assertEqual(_field(self.steps[upload], "if"), "always()")
        self.assertIn("ci-artifacts/cells/${{ matrix.cell }}/", _inputs(self.steps[upload]).get("path", ""))
        ordered = [("uses", "actions/checkout@"), ("uses", "actions/setup-python@"), ("uses", "dtolnay/rust-toolchain@"),
                   ("uses", "Swatinem/rust-cache@"), ("name", "Clear restored local Cargo outputs"),
                   ("uses", "actions/setup-node@"), ("name", "Install Linux build dependencies"),
                   ("name", "Install Windows NASM (optional)"), ("name", "Install client dependencies"),
                   ("name", "Run matrix cell"), ("name", "Upload cell artifact and timing")]
        positions = [_only(self.steps, field, value) for field, value in ordered]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(len(set(positions)), len(positions))


if __name__ == "__main__":
    unittest.main()
