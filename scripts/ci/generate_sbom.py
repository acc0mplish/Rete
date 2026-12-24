#!/usr/bin/env python3
"""Generate and validate a CycloneDX JSON SBOM for all workspace dependencies.

The SBOM covers every Cargo lockfile in the repository (root workspace and
independent client/web/mobile workspaces) plus the client npm lockfile. The
output is CycloneDX JSON 1.5 with one ``library`` component per resolved
package, deduplicated by ecosystem/name/version.

Usage:
  python3 scripts/ci/generate_sbom.py [--root PATH] [--out FILE]
  python3 scripts/ci/generate_sbom.py --validate-only FILE

Generation or format validation failure exits non-zero, which fails the CI
``sbom`` gate and the job step.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import sys
import tomllib
import uuid
from pathlib import Path
from urllib.parse import quote

SKIP_DIRS = {".git", "target", "node_modules", "ci-artifacts", "dist", "build"}
ALLOWED_SPEC_VERSIONS = {"1.4", "1.5", "1.6"}
ALLOWED_COMPONENT_TYPES = {"application", "library", "framework", "file"}
UUID_RE = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
TIMESTAMP_RE = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})"
PURL_RE = r"^pkg:(?:cargo|npm)/[A-Za-z0-9._%~+\-/]+@[A-Za-z0-9._+~\-]+$"
SHA256_RE = r"^[0-9a-f]{64}$"


def discover_lockfiles(root: Path) -> tuple[list[Path], list[Path]]:
    cargo_locks: list[Path] = []
    npm_locks: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            name for name in dirnames if name not in SKIP_DIRS and not name.startswith(".")
        )
        directory = Path(dirpath)
        if "Cargo.lock" in filenames:
            cargo_locks.append(directory / "Cargo.lock")
        if "package-lock.json" in filenames:
            npm_locks.append(directory / "package-lock.json")
    cargo_locks.sort(key=lambda path: (len(path.relative_to(root).parts), path.as_posix()))
    npm_locks.sort(key=lambda path: (len(path.relative_to(root).parts), path.as_posix()))
    return cargo_locks, npm_locks


def cargo_purl(name: str, version: str) -> str:
    return f"pkg:cargo/{quote(name, safe='.-_~')}@{quote(version, safe='.+_-~')}"


def npm_purl(name: str, version: str) -> str:
    if name.startswith("@") and "/" in name:
        scope, package = name[1:].split("/", 1)
        return (
            f"pkg:npm/%40{quote(scope, safe='.-_~')}/"
            f"{quote(package, safe='.-_~')}@{quote(version, safe='.+_-~')}"
        )
    return f"pkg:npm/{quote(name, safe='.-_~')}@{quote(version, safe='.+_-~')}"


def root_metadata(root: Path) -> tuple[str, str]:
    cargo_toml = root / "Cargo.toml"
    name, version = "airhand-workspace", "0.0.0"
    if cargo_toml.exists():
        try:
            data = tomllib.loads(cargo_toml.read_text(encoding="utf-8"))
        except (OSError, tomllib.TOMLDecodeError):
            data = {}
        package = data.get("package") or {}
        workspace = data.get("workspace") or {}
        pkg = workspace.get("package") or {}
        name = str(package.get("name") or name)
        version = str(pkg.get("version") or package.get("version") or version)
    return name, version


def add_component(
    components: dict[str, dict],
    *,
    ecosystem: str,
    name: str,
    version: str,
    purl: str,
    lockfile: str,
    source: str | None = None,
    checksum: str | None = None,
    dev: bool | None = None,
    workspace_member: bool = False,
) -> None:
    key = purl
    component = components.get(key)
    if component is None:
        component = {
            "type": "library",
            "bom-ref": purl,
            "name": name,
            "version": version,
            "purl": purl,
            "properties": [],
        }
        components[key] = component
    properties = {item["name"]: item["value"] for item in component["properties"]}
    properties["airhand:ecosystem"] = ecosystem
    lockfiles = [item for item in properties.get("airhand:lockfiles", "").split(",") if item]
    if lockfile not in lockfiles:
        lockfiles.append(lockfile)
    properties["airhand:lockfiles"] = ",".join(sorted(lockfiles))
    if source:
        properties["airhand:source"] = source
    if dev is not None:
        properties["airhand:dev"] = "true" if dev else "false"
    if workspace_member:
        properties["airhand:workspace-member"] = "true"
    component["properties"] = [
        {"name": key, "value": value} for key, value in sorted(properties.items())
    ]
    if checksum and not component.get("hashes"):
        if len(checksum) == 64 and all(character in "0123456789abcdef" for character in checksum):
            component["hashes"] = [{"alg": "SHA-256", "content": checksum}]


def collect_cargo(root: Path, lockfile: Path, components: dict[str, dict]) -> list[str]:
    errors: list[str] = []
    rel = lockfile.relative_to(root).as_posix()
    try:
        data = tomllib.loads(lockfile.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        return [f"{rel}: cannot parse Cargo.lock: {exc}"]
    packages = data.get("package")
    if not isinstance(packages, list) or not packages:
        return [f"{rel}: Cargo.lock has no [[package]] entries"]
    for package in packages:
        name = package.get("name")
        version = package.get("version")
        if not isinstance(name, str) or not name or not isinstance(version, str) or not version:
            errors.append(f"{rel}: [[package]] missing name/version")
            continue
        source = package.get("source")
        source_text = source if isinstance(source, str) else None
        checksum = package.get("checksum")
        add_component(
            components,
            ecosystem="cargo",
            name=name,
            version=version,
            purl=cargo_purl(name, version),
            lockfile=rel,
            source=source_text,
            checksum=checksum if isinstance(checksum, str) else None,
            workspace_member=source_text is None,
        )
    return errors


def collect_npm(root: Path, lockfile: Path, components: dict[str, dict]) -> list[str]:
    errors: list[str] = []
    rel = lockfile.relative_to(root).as_posix()
    try:
        data = json.loads(lockfile.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"{rel}: cannot parse package-lock.json: {exc}"]
    packages = data.get("packages")
    if isinstance(packages, dict):
        for key, info in packages.items():
            if not key or not isinstance(info, dict):
                continue
            version = info.get("version")
            if not isinstance(version, str) or not version:
                continue
            name = info.get("name")
            if not isinstance(name, str) or not name:
                name = key.rsplit("node_modules/", 1)[-1]
            if not name:
                continue
            add_component(
                components,
                ecosystem="npm",
                name=name,
                version=version,
                purl=npm_purl(name, version),
                lockfile=rel,
                source=info.get("resolved") if isinstance(info.get("resolved"), str) else None,
                dev=info.get("dev") if isinstance(info.get("dev"), bool) else None,
                workspace_member=name == "airhand-client",
            )
        return errors
    dependencies = data.get("dependencies")
    if isinstance(dependencies, dict):
        def walk(items: dict, prefix: str = "") -> None:
            for name, info in items.items():
                if not isinstance(info, dict):
                    continue
                version = info.get("version")
                if isinstance(version, str) and version:
                    add_component(
                        components,
                        ecosystem="npm",
                        name=name,
                        version=version,
                        purl=npm_purl(name, version),
                        lockfile=rel,
                        source=info.get("resolved") if isinstance(info.get("resolved"), str) else None,
                        dev=info.get("dev") if isinstance(info.get("dev"), bool) else None,
                    )
                nested = info.get("dependencies")
                if isinstance(nested, dict):
                    walk(nested, prefix + name + "/")

        walk(dependencies)
        return errors
    return [f"{rel}: package-lock.json has no packages or dependencies map"]


def utc_timestamp() -> str:
    epoch = os.environ.get("SOURCE_DATE_EPOCH")
    if epoch and epoch.isdigit():
        moment = dt.datetime.fromtimestamp(int(epoch), tz=dt.timezone.utc)
    else:
        moment = dt.datetime.now(tz=dt.timezone.utc)
    return moment.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def build_sbom(root: Path) -> tuple[dict, dict]:
    cargo_locks, npm_locks = discover_lockfiles(root)
    if not cargo_locks:
        raise RuntimeError("no Cargo.lock found under repository root")
    components: dict[str, dict] = {}
    errors: list[str] = []
    for lockfile in cargo_locks:
        errors.extend(collect_cargo(root, lockfile, components))
    for lockfile in npm_locks:
        errors.extend(collect_npm(root, lockfile, components))
    if errors:
        raise RuntimeError("; ".join(errors))
    if not components:
        raise RuntimeError("no dependency components were discovered")
    name, version = root_metadata(root)
    lock_digest = hashlib.sha256(
        "\n".join(
            f"{path.relative_to(root).as_posix()}:{hashlib.sha256(path.read_bytes()).hexdigest()}"
            for path in cargo_locks + npm_locks
        ).encode("utf-8")
    ).hexdigest()
    serial = uuid.uuid5(uuid.NAMESPACE_URL, f"airhand-sbom:{lock_digest}")
    ordered_components = sorted(
        components.values(),
        key=lambda item: (item["purl"], item["name"], item["version"]),
    )
    sbom = {
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "serialNumber": f"urn:uuid:{serial}",
        "version": 1,
        "metadata": {
            "timestamp": utc_timestamp(),
            "tools": {
                "components": [
                    {
                        "type": "application",
                        "name": "airhand-ci-sbom",
                        "version": "1.0.0",
                    }
                ]
            },
            "component": {
                "type": "application",
                "bom-ref": "root",
                "name": name,
                "version": version,
            },
            "properties": [
                {
                    "name": "airhand:lockfiles",
                    "value": ",".join(
                        path.relative_to(root).as_posix() for path in cargo_locks + npm_locks
                    ),
                }
            ],
        },
        "components": ordered_components,
    }
    stats = {
        "components": len(ordered_components),
        "cargo": sum(
            1
            for item in ordered_components
            if any(prop["name"] == "airhand:ecosystem" and prop["value"] == "cargo" for prop in item["properties"])
        ),
        "npm": sum(
            1
            for item in ordered_components
            if any(prop["name"] == "airhand:ecosystem" and prop["value"] == "npm" for prop in item["properties"])
        ),
        "lockfiles": [path.relative_to(root).as_posix() for path in cargo_locks + npm_locks],
    }
    return sbom, stats


def validate_sbom(data: object) -> list[str]:
    problems: list[str] = []
    if not isinstance(data, dict):
        return ["SBOM root must be a JSON object"]
    if data.get("bomFormat") != "CycloneDX":
        problems.append("bomFormat must be CycloneDX")
    if data.get("specVersion") not in ALLOWED_SPEC_VERSIONS:
        problems.append(f"specVersion {data.get('specVersion')!r} is not supported")
    if not isinstance(data.get("version"), int) or isinstance(data.get("version"), bool) or data["version"] < 1:
        problems.append("version must be a positive integer")
    serial = data.get("serialNumber")
    if serial is not None:
        import re

        if not re.fullmatch(f"urn:uuid:{UUID_RE}", serial):
            problems.append("serialNumber must be urn:uuid:<uuid>")
    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        problems.append("metadata object is required")
    else:
        import re

        timestamp = metadata.get("timestamp")
        if not isinstance(timestamp, str) or not re.fullmatch(TIMESTAMP_RE, timestamp):
            problems.append("metadata.timestamp must be an ISO-8601 timestamp")
        component = metadata.get("component")
        if not isinstance(component, dict):
            problems.append("metadata.component is required")
        else:
            if component.get("type") not in ALLOWED_COMPONENT_TYPES:
                problems.append("metadata.component.type is invalid")
            if not isinstance(component.get("bom-ref"), str) or not component["bom-ref"]:
                problems.append("metadata.component.bom-ref is required")
            if not isinstance(component.get("name"), str) or not component["name"]:
                problems.append("metadata.component.name is required")
            if not isinstance(component.get("version"), str) or not component["version"]:
                problems.append("metadata.component.version is required")
    components = data.get("components")
    if not isinstance(components, list) or not components:
        problems.append("components must be a non-empty array")
        return problems
    import re

    seen_refs: set[str] = set()
    for index, component in enumerate(components):
        label = f"components[{index}]"
        if not isinstance(component, dict):
            problems.append(f"{label} must be an object")
            continue
        if component.get("type") not in ALLOWED_COMPONENT_TYPES:
            problems.append(f"{label}.type is invalid")
        name = component.get("name")
        version = component.get("version")
        if not isinstance(name, str) or not name:
            problems.append(f"{label}.name is required")
        if not isinstance(version, str) or not version:
            problems.append(f"{label}.version is required")
        ref = component.get("bom-ref")
        if not isinstance(ref, str) or not ref:
            problems.append(f"{label}.bom-ref is required")
        elif ref in seen_refs:
            problems.append(f"{label}.bom-ref duplicates {ref}")
        else:
            seen_refs.add(ref)
        purl = component.get("purl")
        if not isinstance(purl, str) or not re.fullmatch(PURL_RE, purl):
            problems.append(f"{label}.purl is invalid: {purl!r}")
        properties = component.get("properties", [])
        if not isinstance(properties, list):
            problems.append(f"{label}.properties must be an array")
        else:
            for prop in properties:
                if not isinstance(prop, dict):
                    problems.append(f"{label}.properties entry must be an object")
                    continue
                prop_name = prop.get("name")
                if not isinstance(prop_name, str) or not prop_name:
                    problems.append(f"{label}.properties name is required")
                elif ":" not in prop_name:
                    problems.append(f"{label}.properties name must be namespaced: {prop_name}")
                if not isinstance(prop.get("value"), str):
                    problems.append(f"{label}.properties value must be a string")
        hashes = component.get("hashes", [])
        if not isinstance(hashes, list):
            problems.append(f"{label}.hashes must be an array")
        else:
            for hash_item in hashes:
                if not isinstance(hash_item, dict):
                    problems.append(f"{label}.hashes entry must be an object")
                    continue
                if hash_item.get("alg") not in {"SHA-256", "SHA-384", "SHA-512"}:
                    problems.append(f"{label}.hashes alg is invalid")
                content = hash_item.get("content")
                if not isinstance(content, str) or not re.fullmatch(r"[0-9a-fA-F]+", content):
                    problems.append(f"{label}.hashes content is invalid")
                elif hash_item.get("alg") == "SHA-256" and not re.fullmatch(SHA256_RE, content):
                    problems.append(f"{label}.hashes SHA-256 length is invalid")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--validate-only", type=Path, default=None)
    args = parser.parse_args(argv)

    if args.validate_only is not None:
        try:
            data = json.loads(args.validate_only.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            print(f"FAIL: SBOM format validation failed: {exc}", file=sys.stderr)
            return 1
        problems = validate_sbom(data)
        if problems:
            print(f"FAIL: SBOM format validation failed ({len(problems)} problem(s))", file=sys.stderr)
            for problem in problems:
                print(f"  {problem}", file=sys.stderr)
            return 1
        count = len(data.get("components", []))
        print(f"OK: validated CycloneDX JSON ({count} components)")
        return 0

    root = args.root.resolve()
    out = args.out.resolve() if args.out else root / "ci-artifacts" / "sbom.cyclonedx.json"
    try:
        sbom, stats = build_sbom(root)
    except Exception as exc:  # noqa: BLE001 - generation failure must fail CI
        print(f"FAIL: SBOM generation failed: {exc}", file=sys.stderr)
        return 1
    problems = validate_sbom(sbom)
    if problems:
        print(f"FAIL: generated SBOM failed format validation ({len(problems)} problem(s))", file=sys.stderr)
        for problem in problems:
            print(f"  {problem}", file=sys.stderr)
        return 1
    out.parent.mkdir(parents=True, exist_ok=True)
    temporary = out.with_suffix(out.suffix + ".tmp")
    temporary.write_text(json.dumps(sbom, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    temporary.replace(out)
    print(
        f"OK: wrote {out} (validated CycloneDX JSON, {stats['components']} components: "
        f"{stats['cargo']} cargo, {stats['npm']} npm; {len(stats['lockfiles'])} lockfiles)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
