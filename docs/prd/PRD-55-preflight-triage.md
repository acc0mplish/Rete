# PRD-55 설치 전 점검에서 현장 조치 대상 찾기 (#66 #67 #68 #69 #70 #81)

관리자가 선택한 최대 100대의 최신 점검 결과에서 공간 충족으로 보이더라도 서비스 중단·권한 차단·승인 대기인 기기를 찾는다. 기존 일괄 점검 결과 안의 읽기 전용 분류다. 실제 설치·배포·접속 가능·무인 지원 가능 판정, 추가 수집·권한 변경·저장·개인 모드 변경은 하지 않는다.

## 분류 계약

- client/src/components/management/preflightTriage.ts에 export type CheckReason = "evidence" | "space" | "windows" | "macos" | "linux" | "unknown". export function checkReasons(item: BulkPreflightItem): CheckReason[]. 아래 순서, 중복 없음. 이유별 개수는 해당 기기 수로 중복 집계 가능. 전체 결과 기준 명시.
- preflight null이면 evidence만 (정지·장애·미보고·지연·누락별 기존 상세 유지). 공간 부족은 space. Windows service stopped/missing, tray stopped, session signed-out 중 하나면 windows. 정상적인 user 설치 또는 not-applicable만으로 문제로 분류하지 않는다. macOS screen/input denied 또는 restart-required면 macos. Linux headless, capture/input blocked 또는 approval-required면 linux. Wayland 자체는 차단 사유 아님.
- 공통 space unknown 또는 각 OS 진단 필드 중 하나라도 unknown이면 unknown 추가. arch other는 진단 미확인으로 단정하지 않는다. 이유가 없으면 빈 배열. 차단·미확인 혼합과 중복 필드 검증.
- export function filterPreflight(items: readonly BulkPreflightItem[], status: "all" | BulkPreflightStatus, reason: "all" | CheckReason, query: string): readonly BulkPreflightItem[]. 기존 점검 상태 AND 현장 조치 이유 AND 기기 ID 부분 검색(양끝 공백 제거, ASCII 대소문자 무시). 선택 순서와 원본 보존.

## 구현 분배와 검증

1. W1 preflightTriage.ts 구현만 소유. W2 client/tests/management/preflightTriage.test.ts 순수 분류 및 필터 테스트만 소유. 상기 계약 고정.
2. W3 BulkPreflight.tsx, bulkPreflight.css 소유. 기존 필터·단서 문구·상세 유지. 이유별 전체 대수, 새 이유 선택, ID 검색, 전체 조건 초기화, 0건 안내와 각 행의 해당 이유를 한글로 표시. 기존 KLIC 토큰과 390px 접근성. 기존 세션과 선택 변경 초기화 유지. data-testid는 bulk-preflight-reason, bulk-preflight-query, bulk-preflight-reset, bulk-preflight-reasons(행별). 기존 bulk-preflight-filter와 필터 결과 문구 유지.
3. W4 client/tests/management/preflightTriageView.test.ts 소유. 실제 BulkPreflightResults SSR로 이유별 대수·한글·기존 안내·조건 초기화 컨트롤·상세 및 ID 이스케이프 검증. 다른 테스트 수정 금지.
4. 메인 관리 테스트, 타입 검사, 기존 합성 mTLS 보고·실제 OIDC Chrome 선택 후 복합 필터·초기화·추가 요청 없음·모바일 확인. 독립 검토 2건. 사용자가 선택하지 않은 기기 확장 금지.

## 독립 사전 검토 반영

- **W1·W2 분류 계약** — `PlatformPreflight`는 `item.os`와 독립된 유니온. `install`·`screen`·`capture` 필드 존재 여부로 타입 분기. Windows `install: "unknown"` 단독 사례도 검증.
- **W3·W4 기존 SSR 호환** — `bulkPreflight.test.ts:75–86`이 요약 첫 문단, 상태 선택 요소의 속성 순서, ID·등록 세대의 연속 마크업까지 검사함. 기존 구조 유지 명시.
- **메인 Chrome 검증** — 복합 필터 적용 후 0건 안내·전체 집계 불변·세 조건 동시 초기화 확인. 재조회 및 선택 변경 후 필터·검색어 초기화, 이전 결과 미노출도 검증. SSR만으로 상태 전환 검증 불가.
- 이유 필터 option value는 위 CheckReason 영문 키, 초기값 all. W3·W4는 문구 일치보다 구성과 실제 동작을 검증한다.
