# PRD-155 · 조직 목록과 상세 복귀 인수 검증 (#101, #61, #62)

기존 GH-101 격리 통합 환경에서 운영자가 검색한 두 기기를 차례로 확인하는 경로를 재현한다. CMP-03 제품 착수는 CMP-01, CMP-39 선행 조건을 유지한다. 제품·개인 홈·CSS·권한 변경 없음.

- scale_setup.py의 합성 1,202대 환경, 실제 HTTPS와 OIDC, 별도 컨텍스트에서 320px 및 1280px 검증. 검색 Scale Device → 서버 50개씩 두 번째 페이지 → 한 기기 선택 → 목록 중간 기기 상세 → 닫기 후 필터·페이지·기기 ID 순서·선택 ID·건수·열기 버튼 초점 및 0이 아닌 창 스크롤(2px 오차) 일치. 실제 상세 제목 검증.
- 같은 필터의 A 기기 상세 GET 실제 응답을 브라우저 fetch 반환 직전 보류한다. A를 닫고 B의 실제 상세 제목을 확인한 다음 A 응답을 풀어 B가 유지되는지 검증한다. 네이티브 요청 취소와 무관하게 이미 수신한 A 본문이 늦게 전달되어야 한다. 가짜 응답 생성·서버 변경 금지. 식별 URL과 본문 매칭, 전달 완료와 렌더 기회 확인, finally에서 복원한다.
- 로그인 후 검사 구간 WebSocket 생성 및 세션 생성 등 쓰기 요청 감시. 민감 데이터·설정·URL 출력 금지. 실패는 비정상 종료. 기존 인수 시나리오와 독립 실행.
- 소유권은 integration/management/tests/acceptance/ 기준. W1 detail_return.py CLI --config FILE [--chrome], selection.scale_fixture 검증, 로그인, 두 화면별 호출 및 요청 감시. W2 detail_list.py prepare(page,expect) 검색·페이지 이동·선택 후 두 ID 튜플 반환, verify_return(page,expect,first,second) 복귀 검증. W3 detail_late.py verify_late(page,expect,first,second) 지연 검증. W4 detail_guard.py request 감시용 contextmanager observe(page) 작성. W1은 with observe(page): 안에서 prepare, verify_return, verify_late 순서로 실행. D1 ../SCALE.md 실행 안내 추가.
- 메인은 구문 확인 및 실제 합성 시험, 독립 검토 2건 및 통합 후 재검증. 오류 발견 시 제품 완료 판정 금지.

## 검토 반영 (우선)
- W3는 A의 실제 Response.json을 감싸 본문 파싱 완료 직후 반환만 보류한다. A 취소 신호와 B 정상 표시를 확인한 후 실제 파싱값을 돌려준다. 클라이언트 throwIfAborted를 유지하며 취소된 지연 응답의 화면 오염 방지만 검증한다. 취소와 무관한 성공 결과 검증으로 주장하지 않는다. A·B 정상 제목은 해당 응답 device.name과 ID를 확인한다.
- W1은 로그인 뒤 /me의 scopeRevision을 revision으로 받아 prepare(page,expect,revision), verify_return(page,expect,first,second,revision), verify_late(page,expect,first,second,revision) 호출. first,second는 ID 문자열. observe(page)는 인자 변경 없음. W2와 W3 각각 목록 또는 상세 GET 요청·응답 ORIGIN, 경로, X-Rete-Scope-Revision과 응답 scopeRevision, HTTP 200 검증. W2는 검색 결과 1,200대, 첫 페이지 nextCursor와 2페이지 cursor, 각 페이지 50개 ID·순서 일치 검증. W2 종료 시 두 번째 페이지에서 상세 닫힌 상태 유지. W3는 tags.device_row로 각 기기 열기. W1 예외 출력은 유형과 파일명·행만, 원문 금지.
