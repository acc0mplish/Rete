#!/usr/bin/env python3
"""Generate the frozen M0-17 profile matrix oracle from PRD-1 alone.

The expected inclusion tables are computed by this standalone script by
parsing PRD-1 section 7 and appendix H. It never imports or executes the Rust
implementation or the M0-04 manifest seeds, so the Rust profile seed code can
be checked against an independent oracle (PRD-1 section 7 diff-oracle rule).

Usage:
    python3 crates/airhand-module/scripts/generate_profile_matrix.py
    python3 crates/airhand-module/scripts/generate_profile_matrix.py --check
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROLES = ["Host", "Controller", "Relay", "Agent", "Local", "Server"]
ROLE_INDEX = {role: index for index, role in enumerate(ROLES)}
LOWER_TO_ROLE = {role.lower(): role for role in ROLES}
PLATFORMS = ["Windows", "Macos", "Linux", "Android", "Ios", "Web", "Server"]
KINDS = {"Core", "Shared", "Optional", "Platform", "Server"}
PROFILES = ["full", "controller", "agent", "relay", "web-console"]

PROFILE_ROLES = {
    "full": ["Host", "Controller", "Local"],
    "controller": ["Controller", "Local"],
    "agent": ["Agent"],
    "relay": ["Relay", "Server"],
    "web-console": ["Controller", "Local", "Server"],
}

FULL_EXCLUDED_SERVER_MODULES = {
    "server.relay",
    "server.codes",
    "server.limits",
    "server.web-console",
    "account.fleet",
    "policy.org",
    "audit.collect",
    "relay.managed",
}

CONTROLLER_LOCAL_OPTIONAL = {"devices.address-book", "system.update"}
CONTROLLER_PLATFORM_UI_LOCAL = {
    "system.tray",
    "system.autostart",
    "system.popout",
    "system.wallpaper",
}

AGENT_EXISTING_SEED = {
    "core.host",
    "core.proto",
    "core.link",
    "core.identity",
    "terminal",
}
AGENT_NEW_SEED = {
    "files.manager",
    "net.port-forward",
    "automation.mcp",
    "agent.headless",
}

WEB_CONSOLE_BASE = {
    ("core.proto", "Controller"),
    ("core.link", "Controller"),
    ("core.controller", "Controller"),
    ("console.web", "Local"),
    ("server.web-console", "Server"),
    ("media.audio", "Controller"),
    ("clipboard.text-image", "Controller"),
    ("clipboard.files", "Controller"),
}

TEST_BUILD_EXCLUSIONS = {
    "test-no-terminal": {("terminal", "Host"), ("terminal", "Controller")},
    "test-no-mic": {("media.mic", "Host"), ("media.mic", "Controller")},
}

# Store-level permission dedicated to the test build being removed. The
# manifest declares Microphone for media.audio too, but the microphone capture
# permission belongs to the mic pilot (PRD-3 section 15.2); the test build
# removes it from store artifacts even though media.audio playback remains.
TEST_BUILD_EXCLUDED_STORE_PERMISSIONS = {
    "test-no-terminal": [],
    "test-no-mic": ["Microphone"],
}


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def default_oracle_path() -> Path:
    return Path(__file__).resolve().parents[1] / "seeds" / "profile_matrix.json"


def table_rows(text: str) -> list[list[str]]:
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("|") or not line.endswith("|"):
            continue
        cells = [cell.strip() for cell in line[1:-1].split("|")]
        rows.append(cells)
    return rows


def strip_ticks(cell: str) -> str:
    match = re.match(r"^`([^`]+)`$", cell)
    return match.group(1) if match else cell


def parse_61_table(text: str) -> dict[str, dict]:
    modules: dict[str, dict] = {}
    for cells in table_rows(text):
        if len(cells) != 4:
            continue
        if not re.match(r"^`[a-z][a-z0-9.-]*`$", cells[0]):
            continue
        if cells[1] not in KINDS:
            continue
        module = strip_ticks(cells[0])
        roles = [role.strip() for role in cells[2].split(",") if role.strip()]
        if any(role not in ROLES for role in roles):
            continue
        platforms = {role.lower(): [] for role in ROLES}
        for entry in re.findall(r"([a-z]+)=\[([^\]]*)\]", cells[3]):
            role_key, value = entry
            if role_key not in platforms:
                raise ValueError(f"unknown role key in 61 table: {module} {role_key}")
            platforms[role_key] = [p.strip() for p in value.split(",") if p.strip()]
        if any(p not in PLATFORMS for values in platforms.values() for p in values):
            raise ValueError(f"unknown platform in 61 table: {module}")
        modules[module] = {
            "kind": cells[1],
            "roles": roles,
            "platforms": platforms,
        }
    if len(modules) != 61:
        raise ValueError(f"expected 61 modules, parsed {len(modules)}")
    return modules


def parse_entry_table(text: str) -> dict[str, dict]:
    entries: dict[str, dict] = {}
    for cells in table_rows(text):
        if len(cells) != 5:
            continue
        if not re.match(r"^`[a-z][a-z0-9.-]*`$", cells[0]):
            continue
        if cells[1] not in KINDS:
            continue
        stage_match = re.match(r"^M(\d+)$", cells[3])
        if not stage_match:
            continue
        profiles = [p.strip() for p in cells[4].split(",") if p.strip()]
        if any(profile not in PROFILES for profile in profiles):
            continue
        module = strip_ticks(cells[0])
        entries[module] = {
            "kind": cells[1],
            "roles": [r.strip() for r in cells[2].split(",") if r.strip()],
            "entry_stage": int(stage_match.group(1)),
            "profiles": profiles,
        }
    if len(entries) != 13:
        raise ValueError(f"expected 13 new module entry rows, parsed {len(entries)}")
    return entries


def parse_stage_table(text: str) -> dict[str, int]:
    stages: dict[str, int] = {}
    for cells in table_rows(text):
        if len(cells) != 3:
            continue
        if not re.match(r"^`[a-z-]+`$", cells[0]):
            continue
        profile = strip_ticks(cells[0])
        match = re.match(r"^M(\d+)$", cells[1])
        if profile in PROFILES and match:
            stages[profile] = int(match.group(1))
    if sorted(stages) != sorted(PROFILES):
        raise ValueError(f"profile stage table incomplete: {sorted(stages)}")
    return stages


def parse_appendix_h(text: str, modules: dict[str, dict]) -> dict[str, list[dict]]:
    start = text.find("## 부록 H")
    if start < 0:
        raise ValueError("appendix H heading not found")
    appendix = text[start:]
    deps: dict[str, list[dict]] = {module: [] for module in modules}
    for cells in table_rows(appendix):
        if len(cells) != 7:
            continue
        if not re.match(r"^`[a-z][a-z0-9.-]*`$", cells[0]):
            continue
        module = strip_ticks(cells[0])
        if module not in modules:
            continue
        for_role = cells[1]
        if for_role == "all":
            for_roles = list(modules[module]["roles"])
        else:
            for_roles = [r.strip() for r in for_role.split(",") if r.strip()]
            if not for_roles or any(r not in LOWER_TO_ROLE for r in for_roles):
                continue
        target_cell = cells[2]
        if target_cell == "none":
            continue
        if not re.match(r"^`[a-z][a-z0-9.-]*`$", target_cell):
            continue
        target_module = strip_ticks(target_cell)
        target_role_cell = cells[3]
        build_cell = cells[4]
        if build_cell == "none":
            build_platforms: list[str] = []
            build_roles: list[str] = []
        else:
            match = re.match(
                r"^\{platforms:\[([^\]]*)\],roles:\[([^\]]*)\],for_role:([a-z]+)\}$",
                build_cell,
            )
            if not match:
                raise ValueError(f"unparseable build_when in appendix H: {build_cell}")
            build_platforms = [p.strip() for p in match.group(1).split(",") if p.strip()]
            build_role_tokens = [p.strip() for p in match.group(2).split(",") if p.strip()]
            build_roles = []
            for token in build_role_tokens:
                if token not in LOWER_TO_ROLE:
                    raise ValueError(f"unknown build_when role in appendix H: {token}")
                build_roles.append(LOWER_TO_ROLE[token])
        for lower_role in for_roles:
            role = LOWER_TO_ROLE[lower_role]
            if target_role_cell == "각 역할":
                target_role = role
            elif target_role_cell in LOWER_TO_ROLE:
                target_role = LOWER_TO_ROLE[target_role_cell]
            else:
                raise ValueError(f"unknown target role in appendix H: {target_role_cell}")
            deps[module].append(
                {
                    "module": module,
                    "for_role": role,
                    "target_module": target_module,
                    "target_role": target_role,
                    "build_platforms": build_platforms,
                    "build_roles": build_roles,
                }
            )
    return deps


def parse_prd(repo: Path) -> tuple[dict[str, dict], dict[str, dict], dict[str, int], dict[str, list[dict]]]:
    prd = (repo / "docs" / "prd" / "PRD-1-module-foundation.md").read_text(encoding="utf-8")
    modules = parse_61_table(prd)
    entries = parse_entry_table(prd)
    stages = parse_stage_table(prd)
    deps = parse_appendix_h(prd, modules)
    for module in entries:
        if module not in modules:
            raise ValueError(f"entry table module missing from 61 table: {module}")
        if entries[module]["kind"] != modules[module]["kind"]:
            raise ValueError(f"entry table kind mismatch: {module}")
    return modules, entries, stages, deps


def role_order(role: str) -> int:
    return ROLE_INDEX[role]


def unit_sort_key(unit: tuple[str, str]) -> tuple[str, int]:
    return (unit[0], role_order(unit[1]))


def sorted_units(units: set[tuple[str, str]]) -> list[list[str]]:
    return [[module, role] for module, role in sorted(units, key=unit_sort_key)]


def entry_allows(module: str, profile: str, stage: int, entries: dict[str, dict]) -> bool:
    entry = entries.get(module)
    if entry is None:
        return True
    return entry["entry_stage"] <= stage and profile in entry["profiles"]


def platform_supports(module_spec: dict, role: str, platforms: set[str]) -> bool:
    if role not in module_spec["roles"]:
        return False
    return bool(set(module_spec["platforms"][role.lower()]) & platforms)


def build_when_applies(dep: dict, role: str, platforms: set[str]) -> bool:
    if dep["build_platforms"] and not (set(dep["build_platforms"]) & platforms):
        return False
    if dep["build_roles"] and role not in dep["build_roles"]:
        return False
    return True


def profile_seed(
    profile: str,
    platforms: set[str],
    modules: dict[str, dict],
    entries: dict[str, dict],
    stages: dict[str, int],
    deps: dict[str, list[dict]],
    exclusion: str | None,
) -> tuple[set[tuple[str, str]], set[tuple[str, str]]]:
    stage = stages[profile]
    base_profile = "full" if exclusion else profile
    units: set[tuple[str, str]] = set()

    def add(module: str, role: str) -> None:
        if module not in modules:
            return
        if role not in modules[module]["roles"]:
            return
        if not entry_allows(module, base_profile, stage, entries):
            return
        units.add((module, role))

    if base_profile == "full":
        for module, spec in modules.items():
            if module in FULL_EXCLUDED_SERVER_MODULES:
                continue
            if not entry_allows(module, "full", stage, entries):
                continue
            for role in PROFILE_ROLES["full"]:
                if role in spec["roles"]:
                    add(module, role)
    elif base_profile == "controller":
        add("core.proto", "Controller")
        add("core.link", "Controller")
        add("core.controller", "Controller")
        add("core.identity", "Controller")
        add("core.ui-shell", "Local")
        for module, spec in modules.items():
            if spec["kind"] != "Optional":
                continue
            if module in entries:
                if not entry_allows(module, "controller", stage, entries):
                    continue
                # Entry table takes precedence; only profile roles declared here.
                add(module, "Controller")
            elif "Controller" in spec["roles"]:
                add(module, "Controller")
        for module in CONTROLLER_LOCAL_OPTIONAL:
            add(module, "Local")
        for module in CONTROLLER_PLATFORM_UI_LOCAL:
            add(module, "Local")
        for module, entry in entries.items():
            if "controller" in entry["profiles"] and entry["entry_stage"] <= stage:
                for role in ("Controller", "Local"):
                    add(module, role)
    elif base_profile == "agent":
        for module in AGENT_EXISTING_SEED:
            add(module, "Agent")
        for module in AGENT_NEW_SEED:
            if entry_allows(module, "agent", stage, entries):
                add(module, "Agent")
    elif base_profile == "relay":
        add("server.relay", "Relay")
        add("server.codes", "Relay")
        add("server.limits", "Relay")
        add("core.proto", "Relay")
        add("core.link", "Relay")
        for module, entry in entries.items():
            if "relay" in entry["profiles"] and entry["entry_stage"] <= stage:
                add(module, "Server")
    elif base_profile == "web-console":
        for module, role in WEB_CONSOLE_BASE:
            add(module, role)
        for module, entry in entries.items():
            if "web-console" in entry["profiles"] and entry["entry_stage"] <= stage:
                for role in ("Controller", "Local", "Server"):
                    add(module, role)
    else:
        raise ValueError(f"unknown profile: {profile}")

    # Platform filter before closure.
    filtered = {
        (module, role)
        for module, role in units
        if platform_supports(modules[module], role, platforms)
    }

    # Appendix H role-scoped dependency closure.
    closure = set(filtered)
    queue = list(filtered)
    while queue:
        module, role = queue.pop()
        for dep in deps[module]:
            if dep["for_role"] != role:
                continue
            if not build_when_applies(dep, role, platforms):
                continue
            target_module = dep["target_module"]
            target_role = dep["target_role"]
            if target_module not in modules:
                raise ValueError(f"appendix H target missing: {module}->{target_module}")
            if target_role not in modules[target_module]["roles"]:
                continue
            if not entry_allows(target_module, base_profile, stage, entries):
                continue
            if not platform_supports(modules[target_module], target_role, platforms):
                continue
            target = (target_module, target_role)
            if target not in closure:
                closure.add(target)
                queue.append(target)

    if exclusion:
        closure -= TEST_BUILD_EXCLUSIONS[exclusion]
    return closure, filtered


def shared_retained(
    units: set[tuple[str, str]],
    modules: dict[str, dict],
    entries: dict[str, dict],
    deps: dict[str, list[dict]],
    platforms: set[str],
) -> list[list[str]]:
    retained: set[tuple[str, str]] = set()
    for module, role in units:
        if modules[module]["kind"] == "Shared":
            retained.add((module, role))
    # Only Shared modules are shared dependencies. New modules whose entry
    # stage is not reached are not part of the seed; they do not contribute
    # retained dependencies.
    for module, spec in modules.items():
        if module in entries:
            continue
        for role in spec["roles"]:
            if (module, role) in units:
                continue
            for dep in deps[module]:
                if dep["for_role"] != role:
                    continue
                if not build_when_applies(dep, role, platforms):
                    continue
                target = (dep["target_module"], dep["target_role"])
                if target in units and modules[target[0]]["kind"] == "Shared":
                    retained.add(target)
    return sorted_units(retained)


def implicit_allowlist(units: set[tuple[str, str]]) -> list[list[str]]:
    roles = {role for _, role in units}
    allow = {("core.proto", role) for role in roles} | {("core.link", role) for role in roles}
    return sorted_units(allow)


def cell_definitions() -> list[dict]:
    cells: list[dict] = []
    desktop_platforms = [("windows", ["Windows"], "Windows"), ("macos", ["Macos"], "macOS"), ("linux", ["Linux"], "Linux")]
    for profile in ("full", "controller", "agent"):
        for slug, platforms, label in desktop_platforms:
            cells.append(
                {
                    "id": f"{profile}-{slug}",
                    "profile": profile,
                    "platforms": platforms,
                    "platform_label": label,
                    "group": "build",
                    "strength": "deferred",
                    "exclusion": None,
                    "build_definition": {
                        "cargo_workspace": "client/src-tauri",
                        "no_default_features": True,
                        "features": [f"profile-{profile}"],
                    },
                }
            )
    for exclusion in ("test-no-terminal", "test-no-mic"):
        for slug, platforms, label in desktop_platforms:
            cells.append(
                {
                    "id": f"{exclusion}-{slug}",
                    "profile": "full",
                    "platforms": platforms,
                    "platform_label": label,
                    "group": "build",
                    "strength": "gate",
                    "exclusion": exclusion,
                    "excluded_units": sorted_units(TEST_BUILD_EXCLUSIONS[exclusion]),
                    "excluded_store_permissions": TEST_BUILD_EXCLUDED_STORE_PERMISSIONS[exclusion],
                    "excluded_store_permissions_reason": (
                        "Microphone is the mic pilot permission (PRD-3 section 15.2); media.audio remains but the test build removes the microphone capture permission from store artifacts"
                        if TEST_BUILD_EXCLUDED_STORE_PERMISSIONS[exclusion]
                        else "No store permission is dedicated to this test build exclusion"
                    ),
                    "build_definition": {
                        "cargo_workspace": "client/src-tauri",
                        "no_default_features": True,
                        "features": ["profile-full", exclusion],
                    },
                }
            )
    cells.append(
        {
            "id": "controller-android",
            "profile": "controller",
            "platforms": ["Android"],
            "platform_label": "Android",
            "group": "seed_calc",
            "strength": "deferred",
            "exclusion": None,
            "binding_compile": True,
            "build_definition": {
                "cargo_workspace": "android/native",
                "no_default_features": True,
                "binding_compile": True,
                "features": ["profile-controller"],
            },
        }
    )
    cells.append(
        {
            "id": "controller-ios",
            "profile": "controller",
            "platforms": ["Ios"],
            "platform_label": "iOS",
            "group": "seed_calc",
            "strength": "deferred",
            "exclusion": None,
            "binding_compile": True,
            "build_definition": {
                "cargo_workspace": "ios/native",
                "no_default_features": True,
                "binding_compile": True,
                "features": ["profile-controller"],
            },
        }
    )
    cells.append(
        {
            "id": "relay-server",
            "profile": "relay",
            "platforms": ["Server"],
            "platform_label": "Server",
            "group": "seed_calc",
            "strength": "deferred",
            "exclusion": None,
            "build_definition": {
                "cargo_workspace": "server",
                "no_default_features": True,
                "features": ["profile-relay"],
            },
        }
    )
    cells.append(
        {
            "id": "web-console-web-server",
            "profile": "web-console",
            "platforms": ["Web", "Server"],
            "platform_label": "Web+Server",
            "group": "seed_calc",
            "strength": "deferred",
            "exclusion": None,
            "build_definition": {
                "cargo_workspace": "web",
                "no_default_features": True,
                "features": ["profile-web-console"],
            },
        }
    )
    return cells


def basis_for(cell: dict) -> str:
    if cell["exclusion"]:
        return "test_exclusion_unit"
    if cell["group"] == "seed_calc":
        return "seed_calculation_m1_deferred"
    if cell["profile"] == "controller":
        return "host_only_zero_m1_deferred"
    if cell["profile"] == "agent":
        return "outside_agent_seed_m1_deferred"
    return "full_release_zero_m1_deferred"


def generate(repo: Path) -> dict:
    modules, entries, stages, deps = parse_prd(repo)
    cells = cell_definitions()
    if len(cells) != 19:
        raise ValueError(f"expected 19 cells, got {len(cells)}")
    full_by_platform: dict[tuple[str, ...], set[tuple[str, str]]] = {}
    by_id: dict[str, dict] = {}
    for cell in cells:
        platforms = set(cell["platforms"])
        units, _ = profile_seed(
            cell["profile"],
            platforms,
            modules,
            entries,
            stages,
            deps,
            cell["exclusion"],
        )
        cell["stage"] = f"M{stages[cell['profile']]}"
        cell["expected_units"] = sorted_units(units)
        included_modules = {module for module, _ in units}
        cell["excluded_modules"] = sorted(
            module for module in modules if module not in included_modules
        )
        if cell["profile"] == "controller":
            cell["host_only_modules"] = sorted(
                module
                for module, spec in modules.items()
                if spec["roles"] == ["Host"] and module not in included_modules
            )
        cell["shared_retained"] = shared_retained(units, modules, entries, deps, platforms)
        cell["implicit_allowlist"] = implicit_allowlist(units)
        cell["criterion_4_basis"] = basis_for(cell)
        if cell["profile"] == "full" and cell["exclusion"] is None and len(cell["platforms"]) == 1:
            full_by_platform[tuple(cell["platforms"])] = units
        by_id[cell["id"]] = cell
    for cell in cells:
        key = tuple(cell["platforms"])
        if cell["group"] == "build" and cell["exclusion"] and key in full_by_platform:
            diff = full_by_platform[key] - {
                (module, role) for module, role in cell["expected_units"]
            }
            cell["expected_diff_from_full"] = sorted_units(diff)
        elif cell["group"] == "build" and cell["profile"] in ("controller", "agent") and key in full_by_platform:
            diff = full_by_platform[key] - {
                (module, role) for module, role in cell["expected_units"]
            }
            cell["expected_diff_from_full"] = sorted_units(diff)
    # Validate frozen counts and stage.
    if all(stages[p] == 1 for p in PROFILES):
        stage_value = "M1"
    else:
        stage_value = "M" + str(max(stages.values()))
    gate = [cell["id"] for cell in cells if cell["strength"] == "gate"]
    deferred = [cell["id"] for cell in cells if cell["strength"] == "deferred"]
    build = [cell["id"] for cell in cells if cell["group"] == "build"]
    seed_calc = [cell["id"] for cell in cells if cell["group"] == "seed_calc"]
    if (len(gate), len(deferred), len(build), len(seed_calc)) != (6, 13, 15, 4):
        raise ValueError(
            f"unexpected cell group counts: gate={len(gate)} deferred={len(deferred)} "
            f"build={len(build)} seed_calc={len(seed_calc)}"
        )
    return {
        "schema_version": 1,
        "generated_by": "crates/airhand-module/scripts/generate_profile_matrix.py",
        "source": "docs/prd/PRD-1-module-foundation.md section 7 and appendix H (independent of Rust implementation and M0-04 seeds)",
        "stage_policy": "PRD-1 section 7 profile stage table current stage applied to all profiles",
        "stage": stage_value,
        "profile_stages": {profile: f"M{stages[profile]}" for profile in PROFILES},
        "counts": {
            "cells": len(cells),
            "build_cells": len(build),
            "seed_calc_cells": len(seed_calc),
            "gate_strength_cells": len(gate),
            "deferred_cells": len(deferred),
        },
        "cells": cells,
    }


def canonical(data: dict) -> str:
    return json.dumps(data, ensure_ascii=True, indent=1) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=repo_root())
    parser.add_argument("--out", type=Path, default=default_oracle_path())
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    data = generate(args.repo)
    text = canonical(data)
    if args.check:
        if not args.out.exists():
            print(f"FAIL: oracle missing: {args.out}", file=sys.stderr)
            return 1
        if args.out.read_text(encoding="utf-8") != text:
            print(f"FAIL: oracle drift: {args.out}", file=sys.stderr)
            return 1
        print(
            "OK: profile matrix oracle matches PRD-1 "
            f"({data['counts']['cells']} cells, {data['counts']['gate_strength_cells']} gate, "
            f"{data['counts']['deferred_cells']} deferred)"
        )
        return 0
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(text, encoding="utf-8")
    print(
        f"wrote {args.out} ({data['counts']['cells']} cells: "
        f"{data['counts']['build_cells']} build, {data['counts']['seed_calc_cells']} seed_calc; "
        f"{data['counts']['gate_strength_cells']} gate, {data['counts']['deferred_cells']} deferred)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
