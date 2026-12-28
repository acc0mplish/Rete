# PRD-251 제안 모듈 11종 전체 필드 검증과 M2 근거 (#148 #52)

기존 무료 UX 20종·기존 core.identity 하위 2건과 분리해 나머지 제안 11종의 매니페스트 후보를 생성한다. 설계 검토용으로만 사용한다. 역할·플랫폼은 초기 검토 대상이며 지원 선언이 아니다. 가격 정책과 전송 계약을 발명하지 않는다. 동결 운영 시드 61개, 광고 18/21, 폐기 14개 및 모든 기존 생성물 불변. 등록·제품 활성화·선행 게이트 해제 금지.

## 후보 계약

crates/rete-module/seeds/proposed-candidates.json 최상위 schema_version=1, generated_by="crates/rete-module/scripts/generate_proposed_candidates.py", source="docs/prd/PRD-251-proposed-seeds.md", candidates 배열. 각 항목은 status="candidate", tier="unassigned" (단 #110 ui.ocr은 free), github 정수, module. 순서·ID는 check_catalog_coverage.EXPECTED_PROPOSED와 동일. module은 generate_ux_candidates.candidate_module(id) 전체 필드를 기준으로 roles, platforms, depends_on만 다음과 같이 바꾼다. protocol 및 tombstone_extension_id는 null, extension ID 미할당. 기본 꺼짐, entitlement·권한·광고·실행 경로 없음.

- D는 Windows, Macos, Linux 순서. H=Host(D), C=Controller(D), L=Local(D), A=Agent(D), S=Server(Server). 사용하지 않는 플랫폼 역할 키는 빈 배열. 역할별 의존은 H→core.host, C→core.controller, L→core.ui-shell, A→core.host, S→core.proto. 각각 역할 순서대로 module, for_role 및 target_role은 해당 역할, build_when은 platforms 해당 역할의 위 목록, roles 빈 배열, for_role 해당 역할, runtime_when null.
- #102 codec.color HC, #104 input.pen HC (H만 Windows, Linux), #105 session.collab HCS, #108 devices.printer HC, #109 usb.passthrough HC, #110 ui.ocr L, #112 session.chat HC, #113 console.terminal C, #116 ops.inventory AS, #117 ops.patch AS, #118 session.watermark H. 사업 정책·플랫폼 지원·추가 의존성은 정식 편입 전에 재검토한다.

## 분배

- W1 crates/rete-module/scripts/generate_proposed_candidates.py 단독. render(inventory,ux,catalog) -> bytes, 기존 validate_catalog와 validate_inventory로 원본 검증 후 의존 역할·플랫폼 충족 확인. 기존 UX 모듈 팩토리 재사용. UTF8 indent=2 ensure_ascii=False와 마지막 LF. 인자 없음은 단독 출력 생성, --check 읽기 전용 바이트 일치 검사. strict read_inventory, import시 쓰기 금지. 생성은 메인이 실행한다.
- W2 같은 scripts/check_proposed_candidates.py 단독. validate_proposed(inventory,ux,catalog,proposed) 성공 None, 오류 ValueError. 기존 validate_catalog와 same_json 사용. W1이나 UX 팩토리 출력에서 기대 필드 추론 금지. 위 계약의 전체 필드를 독립적으로 고정, 의존 대상 및 지원 플랫폼 확인. 읽기 전용 CLI 성공 한 줄 Proposed seeds OK: 11 candidates, 0 advertised, 0 tombstones. 오류 비정상 종료.
- W3 같은 scripts/test_proposed_candidates.py 단독. W1 render 및 임시 복사 CLI 정상·변조·재현성·입력 누락·의존 불일치·동결 충돌 검증. 실제 트리 쓰기 금지.
- W4 같은 scripts/test_proposed_contract.py 단독. W2 검증에 정상·역할·플랫폼·의존·정보 누락·순서·유료화·번호·광고·프로토콜·경로·숫자형 변조 등 독립 unittest. W3·W4 모두 unittest.main() 사용.
- W5 scripts/ci/run_gates.py 단독. 기존 manifest-drift에 W1 --check 및 W2 CLI 추가. W1 성공 메시지는 Proposed seed drift 0, W2는 위 고정 문구. 기존 14개 게이트 유지.
- W6 docs/prd/M2-gate-report.md 단독. 별도 지시로 제공하는 로컬 기준선 결과만 기록. 기존 판정 보류 및 원격 CI·서명·실기기 미검증 유지.
- 메인 생성·검증, GitHub 후보 대조와 운영 seed 불변, M2 근거 및 독립 검토 확인.
