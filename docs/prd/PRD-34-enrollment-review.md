# PRD-34 · 설치 예정 자산의 공개키 사전 승인과 철회

#57·#56·#64·#58. 개발용 조직 콘솔에서 관리자가 별도 경로로 확인한 설치 예정 자산의 공개키 지문을 대조하고 사전 승인·철회 기록을 보관한다. 이 단계는 관리자의 의사만 기록한다. 실제 조직 증명·기기 개인키 소유 검증, 등록 코드 발급, 인증서·신뢰 저장소 변경, 등록·보고·원격 권한 부여는 전혀 하지 않는다. 합성 fixture만 검증하고 운영 설정과 개인 모드는 유지한다.

## 계약

- 서버 선택 설정 enrollmentCandidates는 정확히 {id,spkiSha256} 객체 배열. id는 기존 plannedAssets의 ID이며 활성·퇴역 설치본 불가. spkiSha256는 기기 공개키 DER SPKI의 SHA-256 소문자 hex 64자. 배열 내 ID와 지문 각각 중복 금지. 생략·빈 배열 비활성. 설정에서 원문 공개키·인증서·비밀키는 수집하지 않는다. 기존 plannedAssets 계약은 유지한다. 관리자 /me에 후보가 하나 이상일 때만 enrollmentReviewSupported:true를 추가한다.
- 실제 관리자 GET/POST /api/management/enrollment-reviews/<id>. 기존 report-watches와 같은 권한·현재 세션 scope revision 확인, GET 본문 및 쿼리 금지, POST 정확한 Origin·JSON 타입·4096바이트 한도·읽기 전후 권한 확인. 미설정·후보 없음·사업장 범위 밖은 관리자 404, 조회자 403. 요청은 정확히 {action:'approve'|'revoke',revision,spkiSha256}. 지문은 관리자의 입력 및 철회 대상 확인값으로 서버 후보와 정확히 일치해야 한다. 응답은 정확히 {id,organizationId,siteId,spkiSha256,revision,state,actor,changedAt}. state는 pending|approved|revoked. revision은 불투명 소문자 64 hex. pending의 actor와 changedAt은 null, 그 외는 관리자 ID와 서버 UTC ISO 밀리초. 잘못된 본문 400 invalid-enrollment-review, 오래된 revision·지문 불일치·허용되지 않은 전이는 409 stale-enrollment-review.
- pending→approved→revoked만 허용한다. 철회한 지문을 같은 조직에서 다른 자산으로 옮기거나 제거 후 재추가해도 다시 승인할 수 없다. 철회된 지문은 revoked와 원래 철회자·시각을 유지한다. 자산의 이름·사업장·지문 변경·후보 제거·등록으로 기존 승인을 무효화하며 설정 복귀도 새 pending부터다. 같은 설정 재시작은 유지한다. 저장된 후보와 현재 인스턴스의 설정이 다르면 차단한다. 이전 설정·이전 revision으로 덮어쓰지 않는다. 모든 승인·철회·승인 무효화를 SQLite 감사에 조직·자산·사업장·지문·서버 시각·고정 동작·관리자 또는 시스템 주체로 원자 기록한다. 감사 실패 시 변경도 롤백한다.
- W1 GH-101 integration/management/{registry.mjs,registry/enrollment-review.mjs,enrollment-review.test.mjs}. registry.enrollmentReview(member,id,body?) 구현. body 생략은 GET. registry/enrollment-review.mjs에서 validEnrollmentCandidates(value,plannedAssets) boolean 내보내기. HTTP 설정 검증 외 직접 registry 생성도 검증. 테이블 enrollment_review_audit. 권한·동시성·재시작·교체·복귀·철회·롤백과 실제 설치본 미생성 테스트.
- W2 GH-101 integration/management/{server.mjs,server/config.mjs,server/http.mjs,server.test.mjs}. HTTP 라우트·설정·거부 테스트. W1 validator 사용. 보고 포트·서비스 토큰과 분리.
- W3 GH-101 client/management/{inventory.ts,enrollmentReview.ts,enrollmentReview.test.ts}. 아래 W4 선택 메서드와 엄격 DTO·ID·지문·시각·주체·상태·요청 일치·오류 검증. 404와 권한 오류 유지, 400/409 고정 코드 외 실패는 unavailable. 재전송 금지.
- W4 GH-100 client/src/components/management/{contracts.ts,OnboardingQueue.tsx,useOnboardingQueue.ts,EnrollmentReviewPanel.tsx,enrollmentReview.css}, client/tests/management/enrollmentReview.test.ts. ManagementSession.enrollmentReviewSupported?:true, EnrollmentReview, EnrollmentReviewCommand, EnrollmentReviewResult=InventoryResult<EnrollmentReview>|{ok:false,error:{status:400,code:'invalid-enrollment-review'}|{status:409,code:'stale-enrollment-review'}}. Inventory.enrollmentReview?(id:DeviceId,body:EnrollmentReviewCommand|null,request:LiveInventoryRequest & {readonly scopeRevision:ScopeRevision}):Promise<EnrollmentReviewResult>, null은 GET. 지원되는 실제 관리자 설치 예정 행에서만 수동 펼침. 조직·사업장·자산과 전체 지문, 상태·변경자·시각을 표시한다. 별도 확인한 소문자 지문 직접 입력이 정확히 일치해야 사전 승인 가능. 자동 채움 금지. 철회는 추가 확인 후 실행, 재승인 불가 안내. 등록·접속 권한이 생기지 않음을 설명한다. 조직·사업장·ID 불일치 차단, 조회 오류·후보 없음·응답 손실 시 구분하고 재조회, 자동 제출 금지. 갱신·닫기·항목 전환 후 이전 결과 제거 및 늦은 권한 실패 처리. KLIC·390px. testid enrollment-toggle, enrollment-state, enrollment-fingerprint, enrollment-input, enrollment-approve, enrollment-revoke, enrollment-confirm-revoke, enrollment-refresh.

GH-100 먼저 통합. 메인이 합성 OIDC 환경에서 기존 온보딩 회귀 및 승인·철회·등록 미발생을 검증한다.

## 검토 반영

- 기존 scope()의 admin은 모든 현 사업장 접근 가능. 권한 축소를 새로 만들지 않는다. 허용 범위는 그대로 검사하며 관리자 후보 부재 404, 조회자 403, 이전 scope revision 거부를 확인한다. organizationId와 siteId는 비공백 문자열이며 한글·공백 포함 가능하다. W3 테스트에 포함한다.
- W1. 후보별 영속 결속 세대 또는 난수 식별자를 설정 변경 시마다 교체한다. A→B→A에서 구 인스턴스 GET·POST 및 과거 revision 모두 차단. 변경 없는 재시작은 승인 유지. 등록 이후에는 이전 ID를 예정으로 복귀할 수 없으며 퇴역 뒤에도 동일하다. 조직·지문 기준 철회 기록은 후보 삭제와 등록에 무관하게 영구 보존한다.
- 현재 단계의 독립적인 사전 승인 기록은 기존 수동 등록 인증서 검증을 대체하지 않는다. 실제 승인·철회용 자격 증명, 조직 신뢰 설정은 변경하지 않는다.
