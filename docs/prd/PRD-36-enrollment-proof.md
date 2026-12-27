# PRD-36 · 사전 승인 공개키의 서명 확인

#57·#56·#64. 로컬 개발용 OIDC 관리자가 이미 사전 승인한 자산에서 별도 경로로 받은 Ed25519 서명을 확인한다. 합성 키로만 시험한다. 개인키는 관리자 화면·HTTP·DB로 받지 않는다. 일회용 공개 질문과 등록 코드는 별개다. 조직 증명·등록 코드·인증서 발급, 신뢰 설정 변경, 보고·접속 권한 부여, 개인 모드 변경은 하지 않는다.

## 계약

- 관리자 /me에 enrollmentReviewSupported가 true일 때만 enrollmentProofSupported:true 추가. GET/POST /api/management/enrollment-proofs/<id>는 PRD-34와 같은 관리자·범위 헤더·Origin·JSON·4096바이트 제한·권한 재검증·쿼리 금지를 적용한다. GET 본문 금지. 실제 승인 상태인 현 결속에만 허용하며 철회·대기·revision 불일치·만료·재사용·잘못된 서명은 409 stale-enrollment-proof, 누락 후보 404, 문법 오류 400 invalid-enrollment-proof. 관리자 외 403.
- POST는 정확히 {action:'challenge',revision} 또는 {action:'verify',revision,nonce,publicKey,signature}. revision은 PRD-34 승인 revision. nonce는 32바이트 무작위 소문자 hex 64자. publicKey는 DER SPKI Ed25519 공개키 44바이트, signature는 64바이트 서명으로 각각 정규 base64url 패딩 없음. node:crypto의 createPublicKey·verify 사용. 정규 DER 재인코딩 대조, Ed25519 타입, SPKI SHA-256이 승인 지문과 일치해야 한다. 서명 대상은 정확히 UTF-8 JSON.stringify(['rete-enrollment-proof-v1',organizationId,siteId,id,revision,nonce,expiresAt])이며 끝 개행 없다. 서버가 구성한 값만 검증한다. 임의 메시지·개인키·URL을 받지 않는다.
- 응답은 정확히 {id,organizationId,siteId,revision,state,nonce,expiresAt,verifiedAt}. state는 none|pending|verified. none은 세 부가 필드 null. pending은 nonce와 expiresAt만 채움. verified는 verifiedAt만 채움. 시각은 서버 UTC ISO 밀리초. 질문은 발급 관리자 actorHash와 현재 승인 결속에 묶이고 10분 미만 유효하다. 동일 주체 새 질문은 이전 질문과 이전 확인 상태를 대체한다. 다른 관리자와 상태를 공유하지 않는다. 서버 시계 역전·만료된 pending은 GET 시 none으로 정리한다. 같은 설정 재시작 유지. 철회·후보 무효화 시 과거 증거·질문 재사용 불가. 유효한 현재 질문에 대한 형식상 정상 verify 시도는 성공/실패 무관 1회만 허용한다. 오래된 nonce로 새 질문을 소모하지 않는다. 상태와 별도 enrollment_proof_audit에 발급·검증 성공·실패 기록을 같은 SQLite 트랜잭션에 저장하고 실패 감사도 커밋 후 409를 반환한다. 감사에는 조직·자산·사업장·주체 해시·결과·서버 시각만 허용한다. 서명·공개키 원문·nonce·개인키·자격 정보는 남기지 않는다. 현재 pending nonce만 상태 테이블에 보관한다.
- W1 GH-101 integration/management/{registry.mjs,registry/enrollment-proof.mjs,enrollment-proof.test.mjs}. registry.enrollmentProof(member,id,body?)와 지원 플래그. 기존 reviewEnrollment를 같은 트랜잭션에서 재사용해 승인 상태와 결속 확인. 실제 합성 키·시간·주체·replay·철회·롤백·재시작 테스트. registry.mjs 기존 길이 기준을 확인해 새 로직을 모듈에 둔다.
- W2 GH-101 integration/management/{server.mjs,server/http.mjs,server.test.mjs}. 라우트와 인증·본문 경계 및 오류 테스트. 원시 입력이나 에러 본문 출력 금지.
- W3 GH-101 client/management/{inventory.ts,enrollmentProof.ts,enrollmentProof.test.ts}. W4 메서드·엄격한 요청 및 응답 DTO와 시각·상태·명령 일치·권한 우선 검증. org/site는 비공백 한글·공백 가능. 개인키·불필요 필드 요청 금지, 재전송 금지. 어댑터 테스트.
- W4 GH-100 client/src/components/management/{contracts.ts,EnrollmentReviewPanel.tsx,useOnboardingQueue.ts,EnrollmentProofPanel.tsx,enrollmentProof.css}, client/tests/management/enrollmentProof.test.ts. ManagementSession.enrollmentProofSupported?:true, EnrollmentProof, EnrollmentProofCommand, EnrollmentProofResult=InventoryResult<EnrollmentProof>|{ok:false,error:{status:400,code:'invalid-enrollment-proof'}|{status:409,code:'stale-enrollment-proof'}}. Inventory.enrollmentProof?(id:DeviceId,body:EnrollmentProofCommand|null,request:LiveInventoryRequest & {readonly scopeRevision:ScopeRevision}):Promise<EnrollmentProofResult>, null은 GET. 지원되는 실제 관리자의 승인된 행에서만 수동 펼침 및 조회, 질문 생성(기존 결과 대체 안내)과 서명 확인. 서명할 정확한 JSON 한 줄·만료 시각과 공개키/서명 입력 두 개. 개인키 입력 금지와 확인 범위 명시. 승인 revision·조직·사업장·ID 대조, 중복·늦은 응답·닫기·권한 격리, 전송 결과 미확인 시 재조회만. KLIC·390px. testid proof-toggle, proof-state, proof-challenge, proof-message, proof-public-key, proof-signature, proof-verify, proof-refresh. 확인 시 '서명 확인됨'과 시각.

GH-100 선병합. 메인은 합성 OIDC와 메모리에서만 생성한 시험 키로 Chrome 실연동을 검증한다. 운영 자격과 실기기 변경은 범위 밖이다.

## 검토 반영

- W1. SQLite 트리거로 승인 철회·후보 변경/삭제 시 모든 관련 주체의 proof 상태를 같은 트랜잭션에서 삭제한다. BEGIN IMMEDIATE 안에서 권한·결속·시각 재확인, 질문 소비·감사를 수행한다. GET과 verify 모두 issuedAt ≤ now < expiresAt 확인, 만료·역전된 질문은 삭제한다. 정상 길이와 정규 base64url 형식이지만 DER 파싱·키 타입·지문·서명 검증 실패 시 해당 질문을 소비한다. 실패 감사·소비는 커밋 후 409를 발생시킨다. 직접 verify·재시작·시계·만료 경계 검사.
- W2 미인증 401, 비관리자 403. W4 OnboardingReader에 enrollmentProof 추가. UI 테스트에 미지원·비관리자·미승인·결속 불일치 차단과 서명 메시지 일치 포함. 중복 전송·늦은 응답·닫기·결과 미확인 후 GET 복구도 검증한다. 메인이 client/tests/management/*.test.ts 및 client/management/*.test.ts를 명시적으로 실행한다.
