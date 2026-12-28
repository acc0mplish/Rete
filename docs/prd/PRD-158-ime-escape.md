# PRD-158 · 한글 조합 취소 시 기기 상세 보존 (#101, #73, #61)

조직 콘솔 상세의 별칭 편집 중 Escape로 입력기 조합을 취소하면 문서 키 처리기가 상세까지 닫아 입력 내용이 사라질 수 있다. 목록 검색은 이미 조합 중 제출을 보류한다. 실제 브라우저에서 두 동작을 각각 검증한다.

- Phase A, 테스트만. W1 integration/management/tests/acceptance/detail_ime.py 신규 check_detail_ime(page,origin,expect). 새 320px 관리자 페이지에 check.sign_in u1, pc1 상세 별칭 입력, 합성 KeyboardEvent Escape isComposing=true 및 별도 isComposing=false keyCode=229를 각자 검증한다. keyCode 속성 실제 값 확인. 두 경우 defaultPrevented=false, 다음 렌더 뒤 상세·초점·별칭 초안 보존, 이미 처리된 Escape 보존과 일반 Escape 닫기·목록 행 포커스 복귀 확인. 편집 저장 없음. detail_guard.observe(page) 활용. 실패 메시지에 값·URL 노출 금지. 실제 OS 입력기 시험과 구분한다.
- Phase A, W2 integration/management/tests/acceptance/search_ime.py 신규 check_search_ime(page,origin,expect). 새 320px 관리자 페이지 로그인. 검색에 합성 한글 받침 조합, 조합 중 목록 요청 없음, compositionend 후 같은 최종 input 중복에도 최종 q 단 한 번 요청, 칩과 값·폭, 지우기·재검색 확인. Playwright 실제 목록 응답 동기화. 추가 저장 없음.
- Phase A, W3 integration/management/tests/acceptance/active_filters.py만. 기존 390px 관리자 및 조회자 시험 보존, main에 W2 후 W1 각각 새 페이지로 호출, 단계별 오류 구분, 성공 메시지 갱신. 기존 인수 CLI 유지.
- 메인이 원본 해시 확인 후 실제 로컬 HTTPS OIDC에서 회귀 재현. 기존 인수 시험의 별도 문제는 신규 검사 실패로 계산하지 않는다.
- Phase B, W4 client/src/components/management/ManagementShell.tsx DetailOverlay의 document keydown 처리에서 isComposing 또는 keyCode 229면 아무 처리 없이 반환. defaultPrevented, inert, 일반 닫기 및 포커스 보존. 다른 핫키·폼·CSS·통신·권한·개인 모드 변경 없음.
- 메인 검증은 Chrome 합성 이벤트 320/390px, 기존 규모 목록 복귀 시험, 타입과 단위, 독립 검토 2건 및 하네스. OS별 후보 선택·물리 한영 전환은 별도.

## 검토 반영
- W1 동일한 bubbles:true, cancelable:true 발행 방식. (isComposing,keyCode)는 (true,27), (false,229), 일반 대조군 (false,27). 실제 속성 확인. 일반 키는 defaultPrevented=true 및 상세 닫힘 확인. 두 조합 조건의 실패 원인 구분.
- W2 compositionend 단독 최종 요청과 응답 확인 후 동일 값의 최종 input을 발행한다. 조합부터 최종 렌더까지 목록 요청 총 1건을 확인한다.

## 수정 전 재현
- b34e1a3의 ManagementShell.tsx 해시 일치 확인. 320px Chrome에서 검색 검증 통과. isComposing과 keyCode 229 두 경우 모두 기본 동작을 취소했고 상세 유지 검증이 실패했다. 이미 처리된 키와 일반 키 대조군은 실패하지 않았다.
