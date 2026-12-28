"""Validate the three macOS profile builds without running their binaries."""

import json
from pathlib import Path, PurePosixPath
import re
import stat


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _read_manifest(path: Path, label: str) -> dict:
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise ValueError(f"{label}: cannot read manifest") from None
    _require(isinstance(manifest, dict), f"{label}: expected a JSON object")
    return manifest


def _check_native(directory: Path, profile: str, version: str) -> None:
    label = f"{profile}/desktop-build.json"
    manifest = _read_manifest(directory / "desktop-build.json", label)
    _require(
        manifest == {
            "schemaVersion": 1,
            "version": version,
            "os": "macos",
            "profile": profile,
            "terminalExcluded": False,
            "microphoneExcluded": False,
        }
        and type(manifest["schemaVersion"]) is int
        and manifest["terminalExcluded"] is False
        and manifest["microphoneExcluded"] is False,
        f"{label}: unexpected build metadata",
    )

    label = f"{profile}/rete.d"
    try:
        with (directory / "rete.d").open(encoding="utf-8") as dep_info:
            first_line = dep_info.readline()
    except (OSError, UnicodeError):
        raise ValueError(f"{label}: cannot read Cargo dep-info") from None
    # Cargo writes one prerequisite list on the first line, escaping spaces in paths.
    rule = re.fullmatch(r".+?(?<!\\):[ \t]+(.+)", first_line.rstrip("\r\n"))
    if rule is None:
        raise ValueError(f"{label}: missing Cargo prerequisite list")
    paths = {
        re.sub(r"\\(.)", r"\1", token)
        for token in re.findall(r"(?:\\.|[^\s\\])+", rule[1])
    }
    for source, expected in {
        "module_gate/controller_host.rs": profile == "controller",
        "host/mod.rs": profile != "controller",
        "host/terminal/mod.rs": profile != "controller",
        "host/module_gate/agent_entry.rs": profile == "agent",
        "clipboard.rs": profile != "agent",
        "console.rs": profile != "agent",
    }.items():
        relative = f"client/src-tauri/src/{source}"
        # Cargo can emit either a workspace-relative or an absolute prerequisite.
        present = any(path == relative or path.endswith(f"/{relative}") for path in paths)
        _require(present == expected, f"{label}: unexpected presence of {relative}")


def _strings(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) and item for item in value)


def _check_js(ui: Path, name: str, label: str) -> None:
    relative = PurePosixPath(name)
    _require(
        not relative.is_absolute() and ".." not in relative.parts,
        f"{label}: JavaScript path must stay inside ui",
    )
    try:
        path = ui / relative
        inside = path.resolve(strict=True).is_relative_to(ui.resolve(strict=True))
        info = path.lstat()
    except (OSError, RuntimeError, ValueError):
        raise ValueError(f"{label}: cannot read declared JavaScript file") from None
    _require(
        inside and stat.S_ISREG(info.st_mode) and info.st_size > 0,
        f"{label}: expected nonempty regular JavaScript file inside ui",
    )


def _check_frontend(ui: Path, profile: str) -> None:
    label = f"{profile}/ui/module-chunks.json"
    manifest = _read_manifest(ui / "module-chunks.json", label)
    files = manifest.get("files")
    boundaries = manifest.get("boundaries")
    chunks = manifest.get("chunkSources")
    _require(
        type(manifest.get("schemaVersion")) is int
        and manifest["schemaVersion"] == 1
        and manifest.get("profile") == profile
        and _strings(files)
        and isinstance(chunks, list)
        and all(isinstance(chunk, dict) for chunk in chunks)
        and isinstance(boundaries, list)
        and all(isinstance(row, dict) for row in boundaries),
        f"{label}: unexpected manifest structure",
    )

    declared_files = set(files)
    seen = set()
    files_by_source = {}
    for chunk in chunks:
        name = chunk.get("file")
        sources = chunk.get("sources")
        _require(
            isinstance(name, str)
            and name in declared_files
            and name not in seen
            and _strings(sources),
            f"{label}: invalid or duplicate chunkSources entry",
        )
        seen.add(name)
        for source in sources:
            files_by_source.setdefault(source, set()).add(name)

    entries = "client/src/modules/entries"
    terminal = f"{entries}/terminal.tsx"
    forbidden = f"{entries}/terminal-agent.tsx"
    if profile == "agent":
        terminal, forbidden = forbidden, terminal
    _require(forbidden not in files_by_source, f"{label}: unexpected source {forbidden}")
    for module, source, expected in (
        ("terminal", terminal, True),
        ("clipboard.text-image", f"{entries}/clipboard-text-image.tsx", profile != "agent"),
    ):
        rows = [row for row in boundaries if row.get("module") == module]
        if len(rows) != 1:
            raise ValueError(f"{label}: expected exactly one {module} boundary")
        row = rows[0]
        boundary_files = row.get("files")
        _require(
            row.get("present") is expected
            and _strings(boundary_files)
            and set(boundary_files) <= declared_files
            and bool(boundary_files) == expected,
            f"{label}: unexpected {module} boundary files or presence",
        )
        boundary_js = {name for name in boundary_files if name.endswith(".js")}
        _require(
            bool(boundary_js) == expected and boundary_js == files_by_source.get(source, set()),
            f"{label}: {module} boundary does not match {source}",
        )
    for name in files:
        if name.endswith(".js"):
            _check_js(ui, name, label)


def check_artifacts(root: Path, version: str) -> None:
    """Require matching desktop, Cargo, and Vite artifacts for every profile."""
    for profile in ("full", "controller", "agent"):
        directory = root / profile
        _check_native(directory, profile, version)
        _check_frontend(directory / "ui", profile)
