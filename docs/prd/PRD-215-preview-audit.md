# PRD-215 · 정책 미리보기 성공 조회 감사

#65 #64 관리자 정책 미리보기의 실제 조회를 로컬 관리 DB에 요청당 한 건 기록한다. PRD-24의 읽기 전용 계산에서 감사 메타데이터만 쓰도록 변경한다. 초안·대상 ID·규칙·결과값·원문 계정과 기기 정보는 저장하지 않는다. 개인 모드, 정책 발행·승인·실행, 응답 계약과 실패 요청에 대한 기존 처리는 유지한다.

- W1 integration/management/registry/policy-preview-audit.mjs 단독. export function reconcilePolicyPreviewAudit(db) 및 export function createPolicyPreviewAudit(db,organizationId) 반환 (configured,page,includeObservation)=>void. STRICT policy_preview_audit 열은 organization_id, actor_hash(기존 actorHash), recorded_at(서버 ISO), module, target_count(1~100), observation_requested(0/1), observed_count(실제 observation 건수)만 저장. recovery-impact-audit 패턴으로 insert changes·total_changes 증가량 1·행 전체 대조. 누락·변조·추가 쓰기·SQL 예외 시 fail(503,'unavailable'). 트랜잭션은 호출자 소유.
- W2 integration/management/registry.mjs 단독. 기존 초기화 및 reconcile에 W1 연결. previewPolicy 성공 계산 뒤 같은 기본 BEGIN IMMEDIATE 트랜잭션 안에서 access.configured와 결과, includeObservation 전달 후 반환. 구형 요청도 기록. 권한·예외·404/409·입력 검증 보존. 기존 파일 길이 증가 최소화, 무관한 변경 금지.
- W3 integration/management/policy-preview.test.mjs 단독. 기존 DB 전체 바이트 동등 검증을 감사 테이블 외 전 테이블 데이터·스키마 불변 및 감사 2행 증가 검증으로 대체. 기존 응답 비교 유지. 기존 fixture로 두 모듈·옵트인 및 미요청·실제 보고 수·actorHash·열 제한·오류시 미기록 검증.
- W4 integration/management/policy-preview-audit.test.mjs 신규. 실제 createRegistry와 임시 SQLite로 BEFORE IGNORE, AFTER 삭제·변조·추가 행·다른 테이블 쓰기, SQL 중단에 대한 503과 트랜잭션 전체 롤백, 트리거 제거 후 재시도, 재시작 보존 검증.
- W5 integration/management/policy-preview-audit-scope.test.mjs 신규. 실제 registry 100건 한 행, 101건·권한 거부·stale·없는 대상 감사 미증가, 주체별 분리 및 본문·대상 원문 미저장 검증.
- W6 integration/management/README.md 단독. 감사 필드·성공 기준·실패 동작·기존 읽기 전용 표현 보완. 조회 감사와 중앙 수집·변조 방지·정책 발행 이력 구분.
- 메인 합성 OIDC HTTPS·mTLS Chrome에서 미리보기 성공 건수와 DB 대조, 감사 쓰기 실패 시 503과 결과 미노출·재시도 확인. 운영 감사 수집·독립 체크포인트와 실제 정책 적용 미검증.

적대 검토 반영 · W2 previewPolicy의 트랜잭션 바깥에서 groupRecoveries와 같이 기존 도메인 오류를 유지하고 SQL 예외를 503 unavailable로 변환한다. W4는 RAISE(ROLLBACK)에서 이미 종료된 트랜잭션의 재롤백 오류가 노출되지 않는지 검증한다. 공유 트랜잭션 함수는 변경하지 않는다.
