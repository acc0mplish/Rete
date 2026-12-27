# PRD-54 조직 콘솔에서 서비스 조회 현황 점검 (#64 #97 #101)

운영자는 별도 도구 없이 최근 24시간 동안 어떤 종류의 조회가 실패했는지, 마지막 요청 시점과 응답 기기·작업 수를 확인한다. 원본 감사 로그 다운로드, 인증 정보 관리, 자동 통지, 원격 명령은 제외한다.

## 서버와 표시 계약

- 관리자 전용 GET /api/management/service-audit-summary. 기존 authorizedMember, scopeRevision, 사람 인증·본문 거부·감사 저장 실패 처리 유지. 쿼리 키 없음. 조회자·서비스 토큰·개인 모드에서 제공하지 않는다.
- 응답 {scopeRevision,asOf,from,items}. 동일 트랜잭션 UTC ISO ms, from = asOf - 86400000ms. 경계는 from 초과 asOf 이하. items는 inventory:read, report-watches:read, policy-evidence:read 순서로 정확히 세 행. 행 {action,ok,denied,invalidQuery,cursorExpired,returnedCount,lastAt}. 0건이면 수치 0, lastAt null. returnedCount는 성공한 조회가 반환한 행 수 합계로 중복 포함. 기기 고유 수, 실행 횟수로 해석 금지.
- service_inventory_audit, service_watch_audit, service_policy_audit에서 현재 조직·허용 사업장과 일치하는 식별 기록만 집계. 현재 회수된 서비스의 과거 기록도 기간 내 포함. 미식별·다른 조직·없어진 사업장·미래 시각 제외. 전체 거부 횟수로 오인하지 않게 화면에 기준 명시. 서비스명, 원문 ID, 토큰, 그룹, 감사 원문과 개인 정보 노출 금지. SQL 집계 및 시간 인덱스. 별도 service_summary_read_audit에 관리자 actor_hash와 recorded_at만 저장, 기존 카운트 불변.
- 조직 화면에서 명시적으로 열 때 요청, 다시 조회·닫기 지원. KLIC 기존 계층 토큰과 반응형 390px 준수. 새로고침 중 이전 결과 제거, 세션 변경·닫기·지연 응답 격리. 취소 뒤 401/403도 기존 세션 가드에 전달. viewer 및 preview에서 숨김. 기존 조직 화면 동작 보존.

## 단독 소유와 검수

1. W1 integration/management/{registry.mjs,registry/service-audit-summary.mjs,server.mjs}. registry.serviceAuditSummary(member,params).
2. W2 integration/management/{service-audit-summary.test.mjs,server.test.mjs}. 권한, 시간 경계, 조직 격리, 알 수 없는 요청 제외, 원자성, 합계 검증.
3. W3 client/src/components/management/contracts.ts와 client/management/{inventory.ts,serviceAuditSummary.ts,serviceAuditSummary.test.ts}. Inventory.getServiceAuditSummary?({scopeRevision,signal}) 계약과 엄격한 응답 검증.
4. W4 client/src/components/management/{ManagementShell.tsx,OrganizationView.tsx,ServiceAuditSummary.tsx,serviceAuditSummary.css}와 client/tests/management/serviceAuditSummary.test.ts. data-testid는 service-audit-toggle, service-audit-row, service-audit-refresh. 기존 세션 가드와 관리 전용 CSS 준수.

메인은 구현 전 독립 검토 2건으로 응답·권한·인덱스 범위를 확정한다. 테스트와 타입 검사, 합성 로컬 CLI 호출 후 OIDC Chrome 관리자·조회자 390px 확인, 최종 SHA 독립 검토 2건 후 로컬 통합한다.

## 독립 사전 검토 2건 반영 (위 내용과 다르면 이 절 우선)

- W1 registry에서 scope(member).admin 재검사. 서비스 ID는 config의 validId 규칙, group_id는 64자 소문자 hex, organization_id와 site_id는 현재 조직·허용 범위 검사. 현재 서비스 설정과 JOIN하지 않는다. 세 원본에 (organization_id,site_id,received_at) 인덱스. 트랜잭션 안 Date.now() 1회. lastAt은 모든 결과의 최종 시각. invalid-query와 cursor-expired는 각각 invalidQuery와 cursorExpired로 매핑. 조회 감사에는 organization_id, actorHash(access.configured), recorded_at = asOf만 기록한다.
- W3 contracts.ts에 OrganizationViewProps.serviceAuditSummary?: ReactNode 추가. get(..., signal, scopeRevision, true)로 인증 상태 전달. 유효한 revision 불일치 403, 형식 오류 UNAVAILABLE. 추가 필드, 중복, 순서 변경, 안전 정수 위반 금지. 요청 합계 0일 때만 lastAt null, 그 외 기간 안인지 확인. returnedCount ≤ ok × 20. 응답은 ServiceAuditSummary, 각 행은 ServiceAuditSummaryItem, 반환형 InventoryResult<ServiceAuditSummary>.
- W4 sessionKey·refreshVersion으로 재마운트. 관리자·조직 권한·세션 준비·API 지원 조건 필요. 로딩·실패·재시도·0건 구분. 닫기·재열기·역순 응답·취소 뒤 동일 세션 접근 거부와 이전 세션 오류 무시 검증. data-testid는 위 계약 유지.
- 메인 관리 테스트는 client/tests/management/*.test.ts와 client/management/*.test.ts를 명시 실행. Chrome에서 열기 전·조회자·preview 요청 0건 확인. PRD-53 합성 로컬 HTTPS 설정에 실제 관리 화면 검증 추가.
