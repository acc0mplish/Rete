# PRD-336 서비스 감사 결과별 요청 건수와 복구 안내 (#64 #73)
관리자가 오류 작업 종류와 발생 횟수를 구분하도록 서비스 감사 탭에 조회한 24시간의 요청 수, 성공·오류·선택 결과 건수와 복구 안내를 추가한다. 전체 관리자 로그와 혼동하지 않는다. 신규 API·개인 모드 변경 없음.
B1 client/src/components/management/serviceAuditMetrics.ts 신규 단독. export type AuditFilter = "all" | "ok" | "errors" | "denied" | "invalidQuery" | "cursorExpired". export function serviceAuditMetrics(items: ServiceAuditSummary["items"], action: "all" | ServiceAuditSummaryItem["action"], filter: AuditFilter) → {rows,total,ok,errors,matched}. total,ok,errors는 작업 유형 범위의 전체·성공·세 오류 합, matched는 결과 필터까지 적용한 요청 수. 반환 행 수 제외, 안전 범위 합계 초과도 정확한 bigint 반환. rows는 선택 결과 1건 이상인 작업 원본 순서. 기존 all/all만 0건 행도 유지. 입력 불변.
B2 같은 디렉터리 ServiceAuditResults.tsx, ServiceAuditSummary.tsx, serviceAuditSummary.css 단독. B1 사용. 기존 필터에 성공·오류 전체 추가, 합계 data-testid service-audit-total, service-audit-ok, service-audit-errors, service-audit-matched. 각 결과 필터와 작업 전환 시 재요청 없음. 선택한 오류 유형별 안전한 한국어 복구 안내, 집계 카드의 개별 지표는 유형 전체라는 설명, 빈 상태와 조회 실패 구분. KLIC 기존 계층과 320px·200% 보존.
B3 client/tests/management/serviceAuditMetrics.test.ts 단독. B1 계약 단위 검사, 각 결과·합계 초과·빈 상태와 교집합 및 불변성. 메인은 OIDC 서버·브라우저에서 오류·성공·사업장 전환 확인.
검토 반영. 성공 0건·오류 0건·전체 무자료·조회 실패 문구 구분. 메인이 성공 0건과 오류 0건을 별도 검증한다.
B2 집계 건수와 복구 안내를 ServiceAuditCounts.tsx로 분리 승인.
