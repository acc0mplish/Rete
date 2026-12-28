# PRD-277 시험용 일회 코드의 만료와 조회 증거 대조 (#57 #56 #64)
단건 상태 조회 감사와 시간 기록의 무결성을 일괄 조회와 맞춘다. 만료된 코드가 정리되지 않아도 소비되지 않아야 한다. 개발 전용 기존 경로·조직과 기기 결속·서명 검증·개인 모드·스키마 유지. 실제 조직 등록과 IP별 운영 제한은 별도다.
- W1 integration/management/registry/enrollment-code-clock.mjs 신규 단독. export function createCodeObserver(db, clockForward, writeOne)는 observe(now) 반환. 기존 observe를 이전하되 시계 저장은 writeOne 후 실제 observed_at 대조. 정상 진행 시 만료된 활성 행만, 역행 시 활성 전체의 digest를 지운다. 조건별 기대 건수와 changes 및 total_changes 차이, 잔류 없음과 시계값을 확인. 역행은 원래 시계 유지, false. 불일치 503 unavailable, 정상 true. 트랜잭션은 호출자 소유.
- W2 integration/management/registry/enrollment-code.mjs만. 기존 expire·saveClock·observe를 W1로 대체. 소비 전 현재 바인딩 확인 뒤 W4의 stateAt(saved, verificationTime(saved.verified_at, now), now)가 pending인지 검사해 잘못된 만료·발급·소비 값이나 digest 길이는 503으로 거부. 정상 만료·재사용·잘못된 대상은 기존 403 유지. 다른 API 불변.
- W3 integration/management/enrollment-code-storage.test.mjs만. fixture 확장. 시계 저장 무시·변경, 만료 시각 연장과 잘못된 digest 길이, 만료 정리 무시·부수 변경, 시계 역행 정리 무시를 원본에서 재현. 각 503과 롤백 및 정상화 후 재시도, 만료 경계 403과 이전 성공 확인. 실 인증정보 금지.
- W4 integration/management/registry/enrollment-code-status.mjs만. stateAt, verificationTime export. 단건 상태 조회 감사도 기존 auditSummary를 활용해 행 수와 필드·대상·부수 변경을 대조한다. 조직이 실제 review와 같음을 확인. 단건 SQLite 오류는 일괄과 같은 503 매핑, 기존 403·404 보존.
- W5 integration/management/enrollment-code.test.mjs만. 단건 감사 삽입 후 삭제·필드 변조·추가행 시 상태 응답 차단 및 503, 전체 롤백·정상 조회 재시도 검증. 기존 테스트 유지.
- W6 integration/management/README.md만. 시계 고수위·만료 정리·상태 감사 대조, 정상 403과 저장 오류 503, 시험용 한계 명시.
단계 A W3 W5 fixture 전용. 메인 원본 해시와 assertion 실패 확인 뒤 단계 B W1 W2 W4 W6 병렬. 메인이 임시 OIDC HTTPS에서 상태 조회 및 소비 오류 복구, 재사용 제한 검증. 독립 검토 2인 후 통합.

## 검토 반영
W2는 check에서 정리 전 파싱된 대상의 활성 행을 먼저 읽어 두고 observe 성공 후 그 행이 현재 결속이면 stateAt·verificationTime을 적용한다. 정상 elapsed는 기존 실패 감사와 403, 손상으로 짧아진 만료도 503 롤백. 역행 시 기존 무효화와 403 유지. 소비는 기존 writeOne 및 사후 조건 필수. W3은 단축되어 이미 만료처럼 보이는 경우도 포함한다.
W5는 기존 commit failure fixture의 부수 INSERT 트리거를 제거하고 동일한 COMMIT 실패를 유지한다. 예를 들어 빈 enrollment_code_status_audit를 실제 스키마와 동일 필드 및 id에 대한 DEFERRABLE INITIALLY DEFERRED 외래키로 재생성하고 부모에 실제 asset ID를 추가해 정상 복구한다. 또는 테스트에 한해 DatabaseSync.prototype.exec의 COMMIT에만 실패를 주입하고 도달을 검증한다. W4는 필드 대조를 위해 필요하면 auditSummary에 기대 조직 ID를 명시 인자로 넘긴다.
