# PRD-229 조직 기기 이동 저장 결과 검증

#56 등록부에서 #58 설치본의 #63 팀 공유를 무효화하는 이동과 #64 관리 이력을 함께 다룬다. SQLite changes=1이어도 후속 트리거가 버전을 되돌리거나 이력을 지우면 성공 응답과 실제 권한이 달라진다.

- W1 integration/management/registry/assignments.mjs 단독. 변경된 대상별 log.run 결과 lastInsertRowid와 원본 saved, fields를 보관. 영수증 저장 뒤 반환 직전 동일 트랜잭션에서 아래 verify를 호출한다. 기존 조기 검사와 재생 경로 보존.
- W2 integration/management/registry/assignment-verification.mjs 신설 단독. export function createAssignmentVerifier(db) 가 반환하는 verify(entries, changes, actor, now) 구현. entries 각 {saved, fields, sequence}는 모든 요청 대상이며 무변경은 sequence 없음. DB 재조회로 원래 id/site/generation/binding과 최종 alias/group/owner/tags(정규 JSON 문자열), version 증가량(변경 1, 그 외 0), 변경된 각 sequence의 binding/id/generation/actor/received_at/fields 원문, 그룹 변경 후 report_watch_scope 부재 대조. 불일치 시 민감 정보 없는 Error로 배치 전체 롤백. 새 스키마 없음.
- W3 integration/management/assignment-atomicity.test.mjs 단독. 후속 대상 트리거가 선행 대상 태그·버전·무변경 대상을 훼손하는 경우 롤백과 정상 재시도 검증.
- W4 integration/management/team-book.test.mjs 단독. 실제 팀 열람에서 이동 시 버전 복원 트리거 실패 후 기존 공유 유지와 정상 재시도 후 공유 제거 검증.
- W5 integration/management/assignment-history-integrity.test.mjs 신설 단독. 이력 삭제·행위자 변경·영수증 삽입 시점 이력 훼손 실패, 이력·영수증·기기 원복과 동일 요청 정상 재시도·재생 검증.
- W6 integration/management/README.md 단독. 운영자를 위한 실패 시 재조회 및 재시도, 검증 한계 한 단락.
- 메인 합성 OIDC Chrome 이동 장애·성공 대조, 통합 검사 및 GitHub 반영. 개인 모드·화면·인증·외부 배포 변경 없음. 실제 설치본 교체, 새 그룹 증명, 독립 감사 보관은 별도.
