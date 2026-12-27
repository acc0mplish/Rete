#!/usr/bin/env python3
"""Generate and validate a CycloneDX JSON SBOM for all workspace dependencies.

The SBOM covers every Cargo lockfile in the repository (root workspace and
independent client/web/mobile workspaces) plus the client npm lockfile. The
output is CycloneDX JSON 1.5 with one ``library`` component per resolved
package, deduplicated by ecosystem/name/version.

Usage:
  python3 scripts/ci/generate_sbom.py [--root PATH] [--out FILE]
  python3 scripts/ci/generate_sbom.py --validate-only FILE
  python3 scripts/ci/generate_sbom.py --notices-out FILE --profile PROFILE --platform OS
  python3 scripts/ci/generate_sbom.py --validate-notices FILE --profile PROFILE --platform OS

Generation or format validation failure exits non-zero, which fails the CI
``sbom`` gate and the job step.
"""
from __future__ import annotations

import argparse
import codecs
import datetime as dt
import hashlib
import json
import os
import re
import sys
import tomllib
import uuid
from html import escape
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
    name, version = "rete-workspace", "0.0.0"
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
    properties["rete:ecosystem"] = ecosystem
    lockfiles = [item for item in properties.get("rete:lockfiles", "").split(",") if item]
    if lockfile not in lockfiles:
        lockfiles.append(lockfile)
    properties["rete:lockfiles"] = ",".join(sorted(lockfiles))
    if source:
        properties["rete:source"] = source
    if dev is not None:
        properties["rete:dev"] = "true" if dev else "false"
    if workspace_member:
        properties["rete:workspace-member"] = "true"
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
                workspace_member=name == "rete-client",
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
    serial = uuid.uuid5(uuid.NAMESPACE_URL, f"rete-sbom:{lock_digest}")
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
                        "name": "rete-ci-sbom",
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
                    "name": "rete:lockfiles",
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
            if any(prop["name"] == "rete:ecosystem" and prop["value"] == "cargo" for prop in item["properties"])
        ),
        "npm": sum(
            1
            for item in ordered_components
            if any(prop["name"] == "rete:ecosystem" and prop["value"] == "npm" for prop in item["properties"])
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
        if not re.fullmatch(f"urn:uuid:{UUID_RE}", serial):
            problems.append("serialNumber must be urn:uuid:<uuid>")
    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        problems.append("metadata object is required")
    else:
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


NOTICE_FILENAME = "rete-package-notices.html"
BUILD_IDENTITY = "client/build-identity.json"
PROFILE_MATRIX = "crates/rete-module/seeds/profile_matrix.json"
MODULE_MANIFESTS = "crates/rete-module/seeds/manifests.json"
DESKTOP_PLATFORMS = {"windows": "Windows", "macos": "Macos", "linux": "Linux"}
DESKTOP_PROFILES = ("full", "controller", "agent")
OPUS_NOTICE = "client/public/libopus-NOTICES.txt"


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def package_notices(root: Path, profile: str, platform: str) -> bytes:
    cell_id = f"{profile}-{platform}"
    cells = read_json(root / PROFILE_MATRIX)["cells"]
    matching = [
        cell for cell in cells
        if cell["id"] == cell_id and cell["profile"] == profile
        and cell["platforms"] == [DESKTOP_PLATFORMS[platform]] and cell["group"] == "build"
    ]
    if len(matching) != 1 or not matching[0]["expected_units"]:
        raise ValueError(f"패키지 구성 기준을 확인할 수 없습니다: {cell_id}")
    units = sorted({tuple(unit) for unit in matching[0]["expected_units"]})
    manifests = {
        module["id"]: module["version"]
        for module in read_json(root / MODULE_MANIFESTS)["modules"]
    }
    tauri = root / "client/src-tauri"
    product_name = read_json(root / BUILD_IDENTITY)["product_name"]
    version = tomllib.loads((tauri / "Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
    notices = [
        (product_name, version, "https://github.com/acc0mplish/Rete", "LICENSE"),
    ]
    # The frontend copies this public notice even when a profile excludes audio.
    opus = read_json(root / "client/package-lock.json")["packages"]["node_modules/libopus-wasm"]
    notices.append(("libopus-wasm", opus["version"], opus["resolved"], OPUS_NOTICE))
    if platform in {"windows", "linux"}:
        cargo_packages = tomllib.loads((tauri / "Cargo.lock").read_text(encoding="utf-8"))["package"]
        versions = [item["version"] for item in cargo_packages if item["name"] == "libaom-sys"]
        upstream = re.fullmatch(r"[^+]+\+libaom\.([0-9]+(?:\.[0-9]+){2})", versions[0]) if len(versions) == 1 else None
        if not upstream:
            raise ValueError("libaom-sys 버전을 확인할 수 없습니다")
        notices.append(("libaom", upstream[1], "https://aomedia.googlesource.com/aom/",
                        "client/src-tauri/licenses/libaom.txt"))
        dock = tomllib.loads((root / "crates/rete-dock/Cargo.toml").read_text(encoding="utf-8"))["package"]
        notices.append((dock["name"], dock["version"], dock["repository"], "crates/rete-dock/LICENSE"))
    if platform == "windows":
        windows = tauri / "windows"
        conpty = read_json(windows / "conpty.json")["version"]
        inf_bytes = (windows / "vdd/MttVDD.inf").read_bytes()
        encoding = "utf-16" if inf_bytes.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) else "utf-8-sig"
        inf = inf_bytes.decode(encoding)
        driver = re.search(
            r"^[ \t]*DriverVer[ \t]*=[ \t]*[^,;\r\n]+,[ \t]*([0-9]+(?:\.[0-9]+){3})[ \t]*(?:;[^\r\n]*)?\r?$",
            inf, re.MULTILINE | re.IGNORECASE,
        )
        fetcher = (root / "client/scripts/fetch-usbip-win2.mjs").read_text(encoding="utf-8")
        usbip = re.search(r'^const VERSION = "([\d.]+)";$', fetcher, re.MULTILINE)
        if not driver or not usbip:
            raise ValueError("Windows 드라이버 버전을 확인할 수 없습니다")
        notices.extend([
            ("ConPTY", conpty, "https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY/",
             "client/src-tauri/windows/conpty/LICENSE.txt"),
            ("MttVDD", driver[1], "https://github.com/VirtualDrivers/Virtual-Display-Driver",
             "client/src-tauri/windows/vdd/LICENSE.txt"),
            ("usbip-win2", usbip[1], "https://github.com/vadimgrn/usbip-win2",
             "client/src-tauri/windows/usbip/LICENSE.txt"),
        ])

    lines = [
        '<!doctype html>', '<html lang="ko">', '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<title>패키지 구성 및 고지</title>', '<h1>패키지 구성 및 고지</h1>',
        f'<p>{escape(product_name)} {escape(version)} · {escape(profile)} · {escape(platform)}</p>',
        '<h2>프로필 구성 모듈</h2>',
        f'<p>구성 기준 <code>{PROFILE_MATRIX}</code> · 버전 출처 <code>{MODULE_MANIFESTS}</code></p>',
        f'<p>{escape(product_name)} 모듈에 적용되는 고지는 아래 LICENSE에서 확인할 수 있습니다.</p>',
        '<ul>',
    ]
    for module, role in units:
        lines.append(f"<li>{escape(module)} · {escape(role)} · {escape(manifests[module])}</li>")
    lines.extend([
        "</ul>", "<h2>패키지 동봉 고지</h2>",
        "<p>공통 고지도 포함됩니다. 고지 목록은 활성 모듈 목록 및 전체 CycloneDX 의존성 목록과 별개입니다.</p>",
    ])
    if platform == "windows":
        lines.append("<p>MttVDD와 usbip-win2 설치는 설치 과정에서 선택할 수 있습니다.</p>")
    for name, component_version, source, notice in notices:
        path = root / notice
        if not path.is_file():
            raise ValueError(f"필수 고지 파일 누락: {notice}")
        content = path.read_text(encoding="utf-8")
        if not content.strip():
            raise ValueError(f"필수 고지 파일이 비어 있습니다: {notice}")
        lines.extend([
            f"<h3>{escape(name)} · {escape(component_version)}</h3>",
            f"<p>출처 <code>{escape(source)}</code><br>고지 파일 <code>{escape(notice)}</code></p>",
            f'<pre style="white-space: pre-wrap">{escape(content)}</pre>',
        ])
    lines.append("</html>")
    return ("\n".join(lines) + "\n").encode("utf-8")


def diagnostic(message: str, *, error: bool = False) -> None:
    stream = sys.stderr if error else sys.stdout
    try:
        print(message, file=stream)
    except UnicodeEncodeError:
        print(message.encode("ascii", "backslashreplace").decode("ascii"), file=stream)


def notice_command(args: argparse.Namespace) -> int:
    try:
        expected = package_notices(args.root, args.profile, args.platform)
        if args.validate_notices:
            if args.validate_notices.read_bytes() != expected:
                raise ValueError("패키지 고지가 프로필, 버전 또는 필수 원문과 일치하지 않습니다")
            if args.frontend_dist:
                chunks = read_json(args.frontend_dist / "module-chunks.json")
                if chunks.get("profile") != args.profile or chunks.get("pilotFeatures") != []:
                    raise ValueError("프런트엔드 빌드 프로필이 패키지 고지와 일치하지 않습니다")
                packaged_opus = args.frontend_dist / Path(OPUS_NOTICE).name
                if packaged_opus.read_bytes() != (args.root / OPUS_NOTICE).read_bytes():
                    raise ValueError("번들 libopus 고지 원문이 일치하지 않습니다")
        else:
            args.notices_out.parent.mkdir(parents=True, exist_ok=True)
            temporary = args.notices_out.with_suffix(args.notices_out.suffix + ".tmp")
            temporary.write_bytes(expected)
            temporary.replace(args.notices_out)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        diagnostic(f"FAIL: package notice processing failed: {exc}", error=True)
        return 1
    action = "validated" if args.validate_notices else "generated"
    diagnostic(f"OK: {action} package notices ({args.profile}/{args.platform})")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--out", type=Path, default=None)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--validate-only", type=Path)
    mode.add_argument("--notices-out", type=Path)
    mode.add_argument("--validate-notices", type=Path)
    parser.add_argument("--profile", choices=DESKTOP_PROFILES)
    parser.add_argument("--platform", choices=DESKTOP_PLATFORMS)
    parser.add_argument("--frontend-dist", type=Path)
    args = parser.parse_args(argv)

    if args.notices_out or args.validate_notices:
        if not args.profile or not args.platform or args.out is not None:
            parser.error("notice mode requires --profile and --platform and disallows --out")
        if args.frontend_dist and args.validate_notices != args.frontend_dist / NOTICE_FILENAME:
            parser.error("--frontend-dist requires validation of the notice file in that directory")
        return notice_command(args)
    if args.profile or args.platform or args.frontend_dist:
        parser.error("profile, platform and frontend options require notice mode")

    if args.validate_only is not None:
        try:
            data = json.loads(args.validate_only.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            diagnostic(f"FAIL: SBOM format validation failed: {exc}", error=True)
            return 1
        problems = validate_sbom(data)
        if problems:
            diagnostic(f"FAIL: SBOM format validation failed ({len(problems)} problem(s))", error=True)
            for problem in problems:
                diagnostic(f"  {problem}", error=True)
            return 1
        count = len(data.get("components", []))
        diagnostic(f"OK: validated CycloneDX JSON ({count} components)")
        return 0

    root = args.root.resolve()
    out = args.out.resolve() if args.out else root / "ci-artifacts" / "sbom.cyclonedx.json"
    try:
        sbom, stats = build_sbom(root)
    except Exception as exc:  # noqa: BLE001 - generation failure must fail CI
        diagnostic(f"FAIL: SBOM generation failed: {exc}", error=True)
        return 1
    problems = validate_sbom(sbom)
    if problems:
        diagnostic(f"FAIL: generated SBOM failed format validation ({len(problems)} problem(s))", error=True)
        for problem in problems:
            diagnostic(f"  {problem}", error=True)
        return 1
    out.parent.mkdir(parents=True, exist_ok=True)
    temporary = out.with_suffix(out.suffix + ".tmp")
    temporary.write_text(json.dumps(sbom, ensure_ascii=True, indent=1) + "\n", encoding="utf-8")
    temporary.replace(out)
    diagnostic(
        f"OK: wrote {out} (validated CycloneDX JSON, {stats['components']} components: "
        f"{stats['cargo']} cargo, {stats['npm']} npm; {len(stats['lockfiles'])} lockfiles)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
