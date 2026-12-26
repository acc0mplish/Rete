#!/usr/bin/env python3
"""Consistency checker v5 for the split PRD-1/2/3.

v4 checked the monolith. The split introduced a new defect class, named in
REVIEW-prd-1-2-3-r2.md: fixes appended as a trailing "분리 후 동결 보완"
section instead of editing the source table/sentence, so supplement and body
disagree on the same cell, and payloads frozen twice across documents drift.

Checks 41-54 are mechanically decidable instances of that class. Passing
FAIL 0 does not close blockers; code-reality checking stays with the
adversarial review. Usage: check_prd_consistency_v5.py [dir]  (default
~/workspace/airhand-review)
"""
import re
import sys
from pathlib import Path

base = Path(sys.argv[1]) if len(sys.argv) > 1 else Path.home() / "workspace/airhand-review"
docs = {
    "PRD-1": (base / "PRD-1-module-foundation.md").read_text(encoding="utf-8"),
    "PRD-2": (base / "PRD-2-protocol.md").read_text(encoding="utf-8"),
    "PRD-3": (base / "PRD-3-policy-entitlement.md").read_text(encoding="utf-8"),
}
fails, warns = [], []


def fail(check, msg):
    fails.append(f"FAIL check{check}: {msg}")


def body(name):
    """Document text before the trailing supplement section."""
    return docs[name].split("## 분리 후 동결 보완")[0]


# 41: supplement section still exists (rules must live in their source)
for name in ("PRD-1", "PRD-2"):
    if "## 분리 후 동결 보완" in docs[name]:
        fail(41, f"{name}: '분리 후 동결 보완' 절 잔존 — 규칙이 원본 표·문장이 아닌 말미 보완 절에 있음")

# 42: agent seed table referenced but absent
if "아래 agent 표" in docs["PRD-1"] and "agent 시드 표" not in docs["PRD-1"]:
    fail(42, "PRD-1: '`agent`: 아래 agent 표' 참조이나 agent 시드 표 실물 없음")

# 43: boundary-ambiguous gate contradiction (body vs supplement)
if "경계 애매 4건은 M0 게이트 조건이다" in docs["PRD-1"] and "경계 애매 4건은 M0 게이트에서 내리고" in docs["PRD-1"]:
    fail(43, "PRD-1: 경계 애매 4건이 본문에선 M0 게이트 조건, 보완 절에선 게이트에서 내림 — 정반대")

# 44: pairing-key rate-limit timing contradiction
if "신원 확인 이후 단계에만 적용" in docs["PRD-1"] and "신원 확인 전 단계에 적용" in docs["PRD-1"]:
    fail(44, "PRD-1: 페어링 키 제한 적용 시점이 신원 확인 이후(본문)/이전(보완 절)으로 충돌")

# 45: ApprovalCancel payload frozen differently across documents
payloads = {}
for name, text in docs.items():
    m = re.search(r"`ApprovalCancel` payload는 `(\[[^\]]*\])`", text)
    if m:
        payloads[name] = m.group(1)
if len(set(payloads.values())) > 1:
    fail(45, f"ApprovalCancel payload가 문서 간 갈림: {payloads}")

# 46: session_range map vs array in PRD-2 body
if "session_range: Option<{min,max}>" in body("PRD-2") and "session_range`는 배열" in body("PRD-2"):
    fail(46, "PRD-2: session_range가 본문 맵형 Option<{min,max}>와 부록 F 배열 [min, max]로 공존")

# 47: advertisement overlap rows only in supplement, not in the decision table
if "단일 선언 역할 미지원+활성" in docs["PRD-2"] and "단일 선언 역할 미지원" not in body("PRD-2"):
    fail(47, "PRD-2: 광고 겹침 셀 행이 보완 절에만 있고 원본 판정표에 없음")

# 48: Pending transitions only in supplement, not in Appendix G enumeration
g = body("PRD-2").split("## 부록 G")[-1].split("## 부록 I")[0]
enum = g.split("전이표가 원본이다:")[-1].split("종료 뒤")[0]
if "Pending에서 승인 시 Accept" in docs["PRD-2"] and "Pending" not in enum:
    fail(48, "PRD-2: Pending 전이가 보완 절에만 있고 부록 G 전이 열거에 없음")

# 49: ApprovalNotice state enum missing in PRD-2 (present in PRD-1)
if "state u8]" in docs["PRD-2"] and "state: u8(0=" not in docs["PRD-2"]:
    fail(49, "PRD-2: ApprovalNotice state u8 값 열거 없음 (PRD-1에만 0=대기,1=승인,2=거부,3=만료)")

# 50: bare cross-document chapter references in PRD-2
for ref in ("6장 `params_hash`", "매니페스트 우선순위"):
    if ref in docs["PRD-2"]:
        fail(50, f"PRD-2: 교차 참조 '{ref}'에 소관 PRD·절 선언 없음")

# 51: PRD-3 signature byte assembly (domain joining / canonical CBOR) absent
freeze = docs["PRD-3"].split("## 형식 동결표")[-1]
if ("rete-policy-v1" in freeze or "airhand-policy-v1" in freeze) and "0x00" not in freeze and "공통 서명 바이트" not in freeze:
    fail(51, "PRD-3: 정책·토큰 서명 도메인 결합 방식(구분자·길이 접두·헤더 재작성) 없음")
if "canonical" not in freeze and "결정적 인코딩" not in freeze:
    fail(51, "PRD-3: 형식 동결표에 canonical CBOR 규칙 없음")

# 52: PRD-3 frozen formats missing fields/value tables the body requires
bundle = next((l for l in freeze.splitlines() if "정책 번들" in l), "")
if "적용 시점" in docs["PRD-3"] and "적용" not in bundle.split("서명")[0]:
    fail(52, "PRD-3: 본문이 번들에 명시한다는 적용 시점(즉시/다음 세션) 필드가 동결표에 없음")
if "time_limited" in freeze and not re.search(r"time_limited.{0,40}(u32|u64|초|기간)", freeze):
    fail(52, "PRD-3: time_limited action에 제한 시간 값 필드 없음")
if "tier u8" in freeze and not re.search(r"free\s*=\s*\d", docs["PRD-3"]):
    fail(52, "PRD-3: tier u8 숫자 배정표 없음")
audit = next((l for l in freeze.splitlines() if "감사 레코드" in l), "")
if "이벤트 u8" in audit and not re.search(r"이벤트.{0,30}0\s*=", docs["PRD-3"]):
    fail(52, "PRD-3: 감사 이벤트·사유 u8 값표 없음")
if "픽스처" in docs["PRD-3"] and "키 주입" not in docs["PRD-3"] and "픽스처 키" not in docs["PRD-3"]:
    fail(52, "PRD-3: M1 픽스처 키 주입 형식(조직 공개키 핀·서버 검증 키·기기 등록 키) 없음")

# 53: Appendix H giant-cell declarations instead of table rows
for line in docs["PRD-1"].splitlines():
    if line.startswith("|") and "신규 모듈 12종은 전부 Optional" in line and len(line) > 400:
        fail(53, "PRD-1: 부록 H 거대 셀 산문이 표 행을 대신함 (신규 모듈 kind 선언 등)")
        break
if not re.search(r"^\|\s*`core\.host`\s*\|[^\n]*display\.topology", docs["PRD-1"], re.M):
    fail(53, "PRD-1: core.host→display.topology 의존이 표 행이 아니라 셀 산문")

# 54: duplicated/garbled sentence left beside a fixed one
for name, text in docs.items():
    if "포함한다.한다" in text:
        fail(54, f"{name}: '포함한다.한다.' 중복 잔존")

for f in fails:
    print(f)
print(f"\nFAIL {len(fails)} / WARN {len(warns)}")
sys.exit(1 if fails else 0)
