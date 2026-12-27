# PRD-47A S1 사용자 인터페이스 모듈 시드 후보 (#148)

W1 단독 crates/rete-module/scripts/{generate_ux_candidates.py,test_ux_candidates.py} 및 crates/rete-module/seeds/ux-candidates.json. 기존 동결된 61개와 광고 예산·tombstone을 변경하지 않는다. 운영 레지스트리 등록 전 검증 가능한 후보 세트다. 기존 manifests.json을 읽기 전용으로 사용한다. 네트워크·시스템 상태·시각에 의존하지 않는다.

- #126 ui.palette, #127 ui.profiles, #133 ui.keys, #135 ui.tabs, #136 ui.view-filter, #140 ui.toolbar, #143 ui.home, #144 ui.modifier. 현재 설계 대상은 Windows, Macos, Linux, Web의 Local 역할 UI 전용이다. 기존 시드와 동일한 전체 필드 구조, Optional, core.ui-shell 의존, entitlement null, 기본 꺼짐, 광고·패킷·프로토콜·확장 ID·새 권한·가짜 구현 경로 없음. 후보 메타데이터는 별도 래퍼로 status=candidate, tier=free, github 번호 및 module 전체 필드를 제공한다. 아직 제품에 활성화하지 않는다.
- generator 기본은 명시된 JSON 생성, --check는 읽기 전용 일치 검증. 엄격한 입력과 출력 검증, 누락·중복·기존 ID 충돌·광고 또는 유료 전환·잘못된 플랫폼·출력 변조 실패 테스트. 기존 시드 필드 변화가 조용히 반영되지 않게 한다. 테스트에서 실제 트리 쓰기 금지. 메인이 생성 및 검증 명령 실행. 나머지 단계 및 동결 변경은 별도다.

## 검토 반영
W1 Local 의존은 Windows·Macos·Linux에서 core.ui-shell, Web에서 console.web으로 build_when.platforms를 분리하고 대상 역할·플랫폼을 검증한다. 생성 JSON은 메인이 generator 실행으로 만든다.

## 후속 후보 목록
[PRD-66](PRD-66-ux-candidates.md)에서 기존 8개에 12개를 추가해 무료 UI 후보 20개를 정의한다. 동결된 운영 시드와 분리한다.
