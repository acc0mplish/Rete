# PRD-35 · 조직 관리자의 사전 승인 변경 이력

#64·#56·#57·#63. 관리자 조직 페이지에서 설치 예정 자산의 승인·철회·설정 변경에 따른 무효화 시점과 주체를 확인한다. 현재 후보 등록이 없어도 이력을 유지한다. 지문은 대조용 끝 12자리만 표시한다. 실제 등록 이력·조직 신뢰 확정·내보내기·로그 삭제를 제공하지 않는다. 개인·미리보기 유지.

## 계약

- 실제 관리자 세션에만 /me의 enrollmentAuditSupported:true 추가. GET /api/management/enrollment-audit, 기존 권한과 X-Rete-Scope-Revision 확인. POST·본문·보고 포트·서비스 토큰 거부. 선택 query는 device(기존 기기 ID 완전 일치), site(현재 사업장 ID 원문), action(approve|revoke|invalidate), cursor. 빈 값·중복·미지원은 400 invalid-query. 허용 범위 밖은 빈 결과.
- enrollment_review_audit에서 조직과 이벤트 당시 사업장 기준으로 필터한다. 현재 허용 사업장 목록 밖은 모든 조회와 합계에서 제외한다. 이전 사업장이 없어지거나 자산이 이동해도 권한을 우회하지 않는다. sequence는 내부 ordinal 역순, 조회 당시 일치하는 최신 20건부터 페이지 이동. 응답은 정확히 {scopeRevision,total,items,nextCursor}. 각 행은 정확히 {eventId,id,siteId,action,actor,recordedAt,fingerprintSuffix}. eventId는 조직·ordinal 기반의 불투명한 고유 소문자 hex 64자(내부 번호 비노출). actor는 approve·revoke 시 당시 관리자 ID, invalidate 시 null. recordedAt은 서버 UTC ISO 밀리초. fingerprintSuffix는 소문자 12자리 hex. 원문 지문·이름·계정 정보·권한 설정·토큰·IP 미노출. 서명된 5분 커서는 최대 512자, 주체·필터·범위·대상 목록과 결합. 결과 변경·변조·재시작·만료 시 400 cursor-expired. SQL 행별 반복 금지.
- 관리자 조회 자체도 별도 enrollment_audit_access에 같은 트랜잭션으로 기록한다. 요청 관리자 actorHash·조직·권한 범위 revision·유효한 필터·서버 UTC·결과(ok,invalid-query,cursor-expired)·반환 대수. 원시 요청·커서·잘못된 필터와 허용되지 않은 사업장 값은 저장하지 않는다. 실패 시 조회 응답을 차단한다. 검증 전 인증 오류는 기존 방식을 유지한다. 해당 접근 로그는 이력 목록과 커서에 영향을 주지 않는다.
- W1 GH-101 integration/management/{registry.mjs,registry/enrollment-audit.mjs,enrollment-audit.test.mjs}. registry.enrollmentAudit(member,params:URLSearchParams), 지원 플래그, 기존 변경 기록 유지. 21건 이상·동일 시각·필터·이전 사업장 제외·후보 삭제·커서와 접근 감사·실패 롤백 테스트.
- W2 GH-101 integration/management/{server.mjs,server.test.mjs}, client/management/{inventory.ts,enrollmentAudit.ts,enrollmentAudit.test.ts}. 보호된 GET 경로. 필터 검증은 W1에 전달해 오류도 감사한다. 현재 어댑터처럼 권한 오류 우선, 필드·행 중복·필터·시각·합계·페이지 크기·주체 검증. 사업장 ID는 비공백 한글·공백 가능. 기존 W3 타입으로 결합한다. HTTP·어댑터 테스트.
- W3 GH-100 client/src/components/management/{contracts.ts,OrganizationView.tsx,ManagementShell.tsx,EnrollmentAudit.tsx,useEnrollmentAudit.ts,enrollmentAudit.css}, client/tests/management/enrollmentAudit.test.ts. EnrollmentAuditAction='approve'|'revoke'|'invalidate', EnrollmentAuditQuery {device:string,site:string|null,action:EnrollmentAuditAction|null,cursor:string|null}, EnrollmentAuditItem, EnrollmentAuditPage, ManagementSession.enrollmentAuditSupported?:true, Inventory.listEnrollmentAudit?(query:EnrollmentAuditQuery,request:LiveInventoryRequest & {readonly scopeRevision:ScopeRevision}):Promise<InventoryResult<EnrollmentAuditPage>>. 빈 device와 null 생략. 실제 지원 관리자만 조직 페이지에서 수동 '사전 승인 변경 이력' 펼침. ID·사업장·동작 필터, 합계·이전·다음, 0건과 오류·만료 복구. 동명 사업장 구분, 지문 끝 12자리 표시와 원문 대조 불가 설명. 무효화는 시스템, 관리자 ID system과 구분한다. 권한·사업장 범위·커서와 요청 생명주기는 기존 온보딩 패턴 유지. 닫기·필터 변경·재조회·계정 변경 시 이전 결과 제거, 늦은 권한 오류 처리. KLIC·390px. testid enrollment-audit-toggle, enrollment-audit-device, enrollment-audit-site, enrollment-audit-action, enrollment-audit-apply, enrollment-audit-reset, enrollment-audit-row, enrollment-audit-next, enrollment-audit-prev, enrollment-audit-first.
- W4 GH-101 integration/management/tests/acceptance/enrollment_audit.py. 독립 --config server.json --prepare로 새 setup.py 합성 환경에 기존 두 기기 유지, 11개 설치 예정(id audit01~audit11, 사업장 s1·s2 분산)과 합성 지문 설정을 별도 server-audit.json으로 생성한다. --config server-audit.json --chrome 단계에서 실제 OIDC 관리자 HTTP로 11개 승인·10개 철회(마지막 audit11 승인 유지), 390px 20+1·필터·초기화·지문 비노출·조회자 403·익명 401·마지막 철회 후 커서 만료와 복구 검증. 운영 설정·원본·실제 인증서 변경 금지. 합성 환경 외 실행 거부, 비밀·원문 출력 금지.

양쪽 결과를 합쳐 검증하고 GH-100 먼저 병합한다. 메인이 재시작으로 설정 무효화와 변경 주체를 독립 확인한다.

## 검토 반영

- W1. invalid-query와 cursor-expired는 감사 커밋 후 오류로 반환하며 기록 잔존 테스트 포함. device 필터 원문은 허용 사업장의 이력에 실제 존재하는 ID만 저장한다. 불일치·범위 밖·무효 조건 원문은 기록하지 않는다. eventId는 프로세스 시작 시 생성한 무작위 비밀키로 HMAC 처리해 동일 프로세스 안에서만 안정적이며 재시작 후 변경한다. 커서와 키 분리. 관리자 범위는 현재 설정의 전체 사업장이므로 이전 사업장 제외는 사업장 삭제 후 재시작 시험으로 확인한다.
- W4는 11개 철회로 마친다. 무효화는 별도 합성 환경에서 메인이 승인 상태로 후보 설정을 제거하고 재시작해 확인한다. 테스트 중 실제 환경이나 원본 설정을 변경하지 않는다.
