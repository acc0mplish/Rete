# PRD-42 정기 보고 확인 후속 조치 (#59 #71 #72)

운영자가 100대 결과에서 기기 ID·개별 확인 작업 ID로 해당 기기를 찾고 누락 원인을 구분한다. 서버의 기존 정기 보고 확인 결과만 쓴다. 원격 실행, 재요청, 보고 설정 변경, 자동 선택, 새 API, 로컬 영속 저장 없음. 개인 화면은 변경하지 않는다.

- W1 단독 client/src/components/management/batchTriage.ts 및 client/tests/management/batchTriage.test.ts. export function watchGroup(state: BatchWatchItem["state"]) returns "excluded" (busy/suspended), "waiting" (waiting), "received" (received), "unfinished" (expired/interrupted/cancelled). export function watchAdvice(state) returns Korean plain string per state. 대기는 기존 작업 재조회, 수신은 정기 보고 수신만 확인, 정지는 정지 사유 확인, busy는 기존 확인 검토, 만료는 기기 최근 보고·연결 확인, 중단은 등록 세대·정지 여부 점검, 취소는 취소 이력 확인. 원인 단정 및 자동 재시작 금지. export function filterWatchItems(items: readonly BatchWatchItem[], state: BatchWatchItem["state"] | "all", query: string, attentionOnly: boolean) returns ordered items. attentionOnly는 excluded 또는 unfinished, 검색은 trim 후 ID 또는 watchId 대소문자 무시 부분 일치, 세 조건 AND. .ts import, 전 상태와 null·불변성·복합 필터 검증.
- W2 단독 client/src/components/management/BatchWatch.tsx, batchWatch.css 및 client/tests/management/batchWatch.test.ts. BatchWatchResults에서 W1 사용. 기존 전체 집계·상태 선택 유지. 검색 input data-testid=batch-watch-search, 후속 점검만 체크박스 batch-watch-attention, 필터 초기화 버튼 batch-watch-clear, 결과 수/전체 수 및 0건 안내, 기기 행에 개별 확인 작업 ID(watchId null이면 미생성 표시), 상태별 안내 표시. 후속 점검 정의 명시. 작업 변경 시 필터 초기화. 검색 Enter로 네트워크 호출 금지. KLIC 토큰·키보드·390px 지원, SSR 회귀 테스트 추가. 기존 POST GET 및 권한 경계 불변.
- 메인 검수는 타입·단위·합성 Chrome 및 독립 검토 2건. 실기기 작업 점유·실행, 알림 발송은 별도.

## 검토 반영
W2 동일 작업을 재조회하는 동안 page가 비워져도 필터는 유지한다. 다른 작업 ID, 세션·범위 초기화 시 검색어 등 필터를 지운다. 대기 중 이전 결과는 노출하지 않는다. BatchWatchResults 단독 렌더 호환 유지. 메인 Chrome에서 재조회/다른 ID 전환을 확인한다.
