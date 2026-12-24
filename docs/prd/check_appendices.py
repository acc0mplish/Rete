#!/usr/bin/env python3
"""PRD-1 appendix/cross-reference checks (E-01, E-02; W3 owned).

Checks:
  - Appendix H dependency rows are machine-convertible (build_when/runtime_when).
  - core.identity has its own appendix H row.
  - Agent seed refs resolve to real modules with Agent role.
  - PRD-1 cross references resolve to real headings in canonical PRD files.
  - Appendix E references are connected to PRD-rest-categories.md (no dangling).
  - provisional_declarations has the frozen 4-row ownership table.
  - P7 counting residual rows are present and pairing-key mitigation is frozen.

Usage: check_appendices.py [dir]
"""
import re
import sys
from pathlib import Path

base = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent
prd1 = (base / "PRD-1-module-foundation.md").read_text(encoding="utf-8")
prd2 = (base / "PRD-2-protocol.md").read_text(encoding="utf-8")
prd3 = (base / "PRD-3-policy-entitlement.md").read_text(encoding="utf-8")
prdrest = (base / "PRD-rest-categories.md").read_text(encoding="utf-8")
inventory = (base / "INVENTORY.md").read_text(encoding="utf-8")

fails = []


def fail(msg):
    fails.append(msg)


ROLES = {"host", "controller", "agent", "relay", "local", "server"}
PLATFORMS = {"Windows", "Macos", "Linux", "Android", "Ios", "Web", "Server"}
RUNTIMES = {"none", "UsbDevicePath"}


def modules_61():
    sec = prd1.split("모듈별 kind·roles·platforms 표")[1].split("매니페스트 잔여 필드")[0]
    out = {}
    for line in sec.splitlines():
        m = re.match(r"\|\s*`([^`]+)`\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|", line)
        if m:
            out[m.group(1)] = [r.strip().lower() for r in m.group(3).split(",")]
    return out


mods = modules_61()
if len(mods) != 61:
    fail(f"61종 표 파싱 {len(mods)}종 (기대 61)")

hline = prd1.split("## 부록 H. 역할별 의존 표 (동결)")[1].split("신규 모듈 진입표")[0]
hlines = [line for line in hline.splitlines() if line.startswith("|")]
try:
    hi = hlines.index("| 모듈 | for_role | 대상 모듈 | 대상 역할 | build_when | runtime_when | 비고 |")
except ValueError:
    hi = -1
    fail("부록 H 의존 표 머리글 열 형식 없음")

rows = hlines[hi + 2:] if hi >= 0 else []
explicit = set()
dep_rows = 0
for line in rows:
    cells = [c.strip() for c in line.strip("|").split("|")]
    if len(cells) != 7:
        fail(f"부록 H 행 열 수 {len(cells)} (기대 7): {line[:80]}")
        continue
    mod_cell, for_role, target, trole, bw, rw, _note = cells
    m = re.match(r"^`([^`]+)`$", mod_cell)
    if not m or m.group(1) not in mods:
        fail(f"부록 H 모듈 오류: {mod_cell}")
        continue
    mod = m.group(1)
    explicit.add(mod)
    mod_roles = mods[mod]
    if for_role == "all":
        frs = mod_roles
    else:
        frs = [x.strip() for x in for_role.split(",")]
        if not frs or any(x not in ROLES for x in frs) or any(x not in mod_roles for x in frs):
            fail(f"부록 H for_role 오류: {mod} {for_role}")
    if target == "none":
        if not (trole == "none" and bw == "none" and rw == "none"):
            fail(f"부록 H none 행 형식 오류: {line[:90]}")
    else:
        mt = re.match(r"^`([^`]+)`$", target)
        if not mt or mt.group(1) not in mods:
            fail(f"부록 H 대상 모듈 오류: {mod} -> {target}")
        else:
            tmod = mt.group(1)
            if trole == "각 역할":
                trs = frs
            elif trole in ROLES:
                trs = [trole]
            else:
                trs = []
                fail(f"부록 H 대상 역할 오류: {mod} -> {tmod} {trole}")
            if any(r not in mods[tmod] for r in trs):
                fail(f"부록 H 대상 역할 미선언: {mod} -> {tmod} {trs}")
        if rw not in RUNTIMES:
            fail(f"부록 H runtime_when 오류: {mod} -> {target} {rw}")
        if bw != "none":
            mb = re.match(
                r"^\{platforms:\[([^\]]*)\],roles:\[([^\]]*)\],for_role:([a-z]+)\}$", bw
            )
            if not mb:
                fail(f"부록 H build_when 형식 오류: {mod} {bw}")
            else:
                plats = [x.strip() for x in mb.group(1).split(",") if x.strip()]
                roles = [x.strip() for x in mb.group(2).split(",") if x.strip()]
                frole = mb.group(3)
                if not plats or any(x not in PLATFORMS for x in plats):
                    fail(f"부록 H build_when platforms 오류: {mod} {plats}")
                if not roles or any(x not in ROLES for x in roles):
                    fail(f"부록 H build_when roles 오류: {mod} {roles}")
                if for_role != "all" and (frole != for_role or roles != [for_role]):
                    fail(f"부록 H build_when for_role 불일치: {mod} {bw} vs {for_role}")
    dep_rows += 1

if dep_rows == 0:
    fail("부록 H 의존 행 0개")
if not any(re.match(r"^\| `core\.identity` \|", line) for line in rows):
    fail("core.identity 자기 행 없음")

seed = re.search(r"\| 구분 \| 모듈 \(Agent 역할\) \|.*?\n\n", prd1, re.S)
if not seed:
    fail("agent 시드 표 없음")
else:
    for mod in re.findall(r"`([^`]+)`", seed.group(0)):
        if mod not in mods:
            fail(f"agent 시드 미선언 모듈: {mod}")
        elif "agent" not in mods[mod]:
            fail(f"agent 시드 모듈에 Agent 역할 없음: {mod}")
        elif mod not in explicit and mod not in ("core.proto", "core.link"):
            fail(f"agent 시드 모듈에 부록 H 행 없음: {mod}")

# Cross-reference existence.
for m in re.finditer(r"PRD-2\s*(\d+)장", prd1):
    ch = m.group(1)
    if not re.search(rf"^## {ch}\.", prd2, re.M):
        fail(f"PRD-2 {ch}장 미실재")
for m in re.finditer(r"PRD-2\s*부록 ([A-I])", prd1):
    a = m.group(1)
    if not re.search(rf"^## 부록 {a}\.", prd2, re.M):
        fail(f"PRD-2 부록 {a} 미실재")
for m in re.finditer(r"PRD-3\s*(\d+)장", prd1):
    ch = m.group(1)
    if not re.search(rf"^## {ch}\.", prd3, re.M):
        fail(f"PRD-3 {ch}장 미실재")
for m in re.finditer(r"PRD-rest(?:-categories\.md)?\s*(\d+)장", prd1):
    ch = m.group(1)
    if ch in {"12", "13", "14", "17", "19"}:
        continue  # 해당 단계에서 작성
    if not re.search(rf"^## {ch}장\.", prdrest, re.M):
        fail(f"PRD-rest {ch}장 미실재")
for m in re.finditer(r"PRD-rest(?:-categories\.md)?\s*부록 ([A-Z])", prd1):
    a = m.group(1)
    if not re.search(rf"^## 부록 {a}\.", prdrest, re.M):
        fail(f"PRD-rest 부록 {a} 미실재")

# Bare chapter/appendix refs: resolve through the cross-reference table.
ref_docs = {
    "PRD-1-module-foundation.md": prd1,
    "PRD-2-protocol.md": prd2,
    "PRD-3-policy-entitlement.md": prd3,
    "PRD-rest-categories.md": prdrest,
}
chapter_headers = {
    name: {int(n) for n in re.findall(r"^## (\d+)(?:장)?\.", text, re.M)}
    for name, text in ref_docs.items()
}
appendix_headers = {
    name: set(re.findall(r"^## 부록 ([A-Z])\.", text, re.M))
    for name, text in ref_docs.items()
}
ct_start = prd1.index("교차 참조 대상 (정본)")
ct_end = prd1.index("정본 교차 참조 검사", ct_start)
ct_lines = [l for l in prd1[ct_start:ct_end].splitlines() if l.startswith("|")]
chap_map, app_map = {}, {}
for line in ct_lines[2:]:
    cells = [c.strip() for c in line.strip("|").split("|")]
    if len(cells) < 2:
        continue
    fname = cells[1].strip("`")
    if fname not in ref_docs:
        continue
    for n in re.findall(r"(\d+)장", cells[0]):
        chap_map.setdefault(int(n), set()).add(fname)
    for group in re.findall(r"부록 ([A-Z](?:·[A-Z])*)", cells[0]):
        for a in group.split("·"):
            app_map.setdefault(a, set()).add(fname)

PLACEHOLDER_CHAPTERS = {12, 13, 14, 17, 19}
bare_chapter_refs = 0
bare_appendix_refs = 0
inventory_refs = 0
for m in re.finditer(r"(\d+)장", prd1):
    pre = prd1[max(0, m.start() - 25):m.start()]
    if re.search(r"PRD-(?:2|3|rest(?:-categories\.md)?)`?\s*$", pre):
        continue
    n = int(m.group(1))
    mapped = chap_map.get(n, set())
    bare_chapter_refs += 1
    if n in PLACEHOLDER_CHAPTERS and "PRD-rest-categories.md" in mapped:
        continue
    if n in chapter_headers["PRD-1-module-foundation.md"]:
        continue
    if not any(n in chapter_headers.get(name, set()) for name in mapped):
        fail(f"bare {n}장 미실재 또는 교차 참조 표 미등재")

for m in re.finditer(r"부록 ([A-Z])", prd1):
    a = m.group(1)
    if a == "X":
        continue
    pre = prd1[max(0, m.start() - 30):m.start()]
    if re.search(r"PRD-(?:2|3|rest(?:-categories\.md)?)`?\s*$", pre):
        continue
    bare_appendix_refs += 1
    mapped = app_map.get(a, set())
    if a in {"A", "B"} and "PRD-rest-categories.md" in mapped:
        continue  # 해당 단계에서 작성
    if a in appendix_headers["PRD-1-module-foundation.md"]:
        continue
    if not any(a in appendix_headers.get(name, set()) for name in mapped):
        fail(f"bare 부록 {a} 미실재 또는 교차 참조 표 미등재")

inventory_headers = {int(n) for n in re.findall(r"^## (\d+)\.", inventory, re.M)}
for line in prd1.splitlines():
    if "INVENTORY" not in line:
        continue
    for m in re.finditer(r"(\d+)(?:~(\d+))?절", line):
        lo = int(m.group(1))
        hi = int(m.group(2) or lo)
        for n in range(lo, hi + 1):
            inventory_refs += 1
            if n not in inventory_headers:
                fail(f"INVENTORY {n}절 미실재")

# Appendix E references must connect to PRD-rest-categories.md.
cross_table = lost_header = False
appendix_e_refs = 0
for line in prd1.splitlines():
    if "교차 참조 대상 (정본)" in line:
        cross_table = True
    if cross_table and line.startswith("|"):
        if "PRD-rest-categories.md" in line and "부록 E" in line:
            appendix_e_refs += 1
            continue
    if "부록 E" in line and "PRD-rest" not in line:
        fail(f"부록 E 참조가 PRD-rest-categories.md에 연결되지 않음: {line[:80]}")
    elif "부록 E" in line:
        appendix_e_refs += 1

# provisional 4-item table.
prov = re.findall(
    r"^\| `([^`]+)` \| `([^`]+)` \| `client/src-tauri/src/devices\.rs` `Device` 필드 \| `([^`]+)` 작업 게이트 \|$",
    prd1,
    re.M,
)
if len(prov) != 4:
    fail(f"provisional_declarations 4행 표 파싱 {len(prov)}건 (기대 4)")
for ident, owner, gate in prov:
    if owner not in mods or gate not in mods:
        fail(f"provisional 소유/게이트 모듈 미실재: {ident} {owner} {gate}")

# P7 counting residual rows and pairing-key mitigation.
p7_table = prd1.split("rate limit 계수표")[1].split("## 4.")[0]
for row in (
    "직접연결 경로 승격",
    "DirectHub offering 없음 시도",
    "DirectHub 전역 상한 거부",
    "호스트 등록 연결",
    "페어링 키",
):
    if row not in p7_table:
        fail(f"P7 계수표 누락 행: {row}")
if "완화 방안은 E-02에서 확정" in prd1:
    fail("P7 페어링 키 완화 방안 미확정 문구 잔존")
if "완화 방안은 다음과 같이 확정한다" not in prd1:
    fail("P7 페어링 키 완화 방안 확정 문구 없음")

for f in fails:
    print("FAIL:", f)
print(f"PASS: appendix H rows={dep_rows}, appendix E refs={appendix_e_refs}, "
      f"core.identity self row=yes, "
      f"agent seed refs=yes, provisional rows={len(prov)}, "
      f"bare chapter refs={bare_chapter_refs}, bare appendix refs={bare_appendix_refs}, "
      f"INVENTORY refs={inventory_refs}, fails={len(fails)}")
sys.exit(1 if fails else 0)
