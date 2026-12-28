# PRD-220 · 등록 승인·회수와 감사 결과의 일치 확인

#57 #56 #64 조직 관리자 등록 후보 승인·회수 명령과 구성 변경 시 이전 승인의 무효화를 같은 SQLite 트랜잭션에서 확인한다. 승인 회수 뒤 이전 증명과 사용 가능한 개발 코드가 남으면 성공을 반환하지 않는다. 검증 실패 시 전체 롤백하고 기존 상태를 유지한다. 기존 인증·서명·코드 알고리즘·세션·개인 모드 변경 없음. 실제 등록이나 활성 세션 종료를 수행하지 않는다.

- W1 integration/management/registry/enrollment-review.mjs 단독. auditWriter는 각 insert의 changes=1, 해당 insert만 total_changes 증가 1, ordinal로 다시 읽은 7개 필드 일치 확인. 승인·회수 UPDATE와 구성 동기화 DELETE·INSERT 각각 changes=1 확인. 감사 뒤 승인·회수 대상의 id,site_id,name,spki_sha256,binding,approved_by,approved_at 전체가 의도한 값과 일치해야 함. 구성 삭제 뒤 행 부재, 삽입 뒤 전체값 확인. 변경·삭제 뒤 W2 assertReviewCleared(db,id) 실행. 기존 SQL 예외·검증 오류 보존, 새 불일치 fail(503,'unavailable'). 정상 연쇄 트리거는 허용. 트랜잭션 소유 유지.
- W2 integration/management/registry/review-cleared.mjs 신규. export function assertReviewCleared(db,id). 테이블이 있는 경우 해당 id의 enrollment_proof 행 또는 digest IS NOT NULL인 enrollment_code 행이 하나라도 있으면 fail(503,'unavailable'). 초기 구형 DB에서 해당 테이블 자체가 없는 경우 허용. 저장된 코드나 권한 정보 읽어 출력하지 말 것. 읽기 전용.
- W3 integration/management/enrollment-review.test.mjs 단독. 실제 fixture 승인·회수의 감사 IGNORE·삭제·변조·추가 쓰기와 변경 무시를 재현. 성공 오표시 금지와 롤백·재시도 확인. 기존 단언 보존.
- W4 integration/management/enrollment-code.test.mjs 단독. 기존 fixture로 회수 시 증명 삭제 무시 및 개발 코드 무효화 누락을 각각 재현하고 503·승인 원상 복구, 정상 재시도 뒤 증명과 활성 코드 사라짐, 재시작 후 회수 유지 검증. 합성 키만 사용하고 원문 노출 금지.
- W5 integration/management/review-reconcile.test.mjs 신규. 실제 registry의 승인 후 사업장·이름·후보 변경 시 무효화 감사 누락 및 삭제·삽입 무시·변조 실패 롤백과 정상 재시작, 다른 후보 격리 검사.
- W6 integration/management/README.md 단독. 정상 승인·회수와 구성 변경, 실패 시 롤백 후 현 상태 재확인, 미등록·개발 코드 범위, 운영 키 폐기와 차이 설명.
- 메인 임시 HTTPS·OIDC에서 승인·회수 감사 실패와 복구 및 개발 코드·일반 조회자 격리 확인. 운영 신뢰 회전, 외부 감사 수집, 활성 세션 강제 종료는 별도.

적대 검토 반영 · W1 구성 동기화에서 모든 삭제·삽입 완료 뒤 변경 ID 전체에 W2 및 최종 행 재확인, 무효화 감사 행도 이때 재확인한다. reconcileEnrollmentReviews의 기존 반환 계약 보존. W1 승인·회수의 최종 revocation 존재와 actor·시각을 재검증한다. W3 승인 UPDATE 중 revoke 감사 삽입, W5 DELETE 후 감사 삭제와 재삽입 시 이전 proof 부활 회귀를 추가한다. 정상 구성에서 변경 없는 ID는 증명이 유효할 수 있으므로 정리 대상에서 제외한다.
