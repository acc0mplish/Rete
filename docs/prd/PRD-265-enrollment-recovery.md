# PRD-265 등록 작업 응답 유실 후 한국어 복구 안내 (#73 #57)
관리자가 서버에 반영됐을 수도 있는 변경을 곧바로 재전송하지 않도록 한다. 사전 승인·철회, 질문 생성·서명 확인, 등록 예외 저장·해제의 결과 미확인 시 어떤 작업이었는지 알리고 수동 조회로 현재 기록을 대조한다. 이전 요청이 성공했는지 추론하지 않는다. 기존 KLIC 버튼, role, 권한과 읽기 경로 유지. 개인 모드·API·등록 권한 불변.
- W1 client/src/components/management/enrollmentRecovery.ts만. export type EnrollmentOperation = "approve" | "revoke" | "challenge" | "verify" | "save" | "clear". export function enrollmentRecovery(operation:EnrollmentOperation, refreshed:boolean):string. 미확인 시 작업명, 결과를 확인할 수 없음, 다시 전송하지 말고 조회부터 하라는 한국어 지침. 승인·철회와 질문·서명은 ‘다시 조회’, 예외는 ‘갱신’. 조회 후에는 작업명과 현재 기록에서 대조할 항목 안내, 이전 요청의 성공 여부는 단정할 수 없음을 명시. 승인·철회 상태와 변경자, 질문 상태와 만료 여부, 서명 확인 상태, 예외 담당자·사유·준비 상태 또는 해제 여부 등. 고정 문구만. 질문 재생성 시 이전 기록 대체 주의.
- W2 client/src/components/management/EnrollmentReviewPanel.tsx만. W1 사용. 사전 승인·철회 대응.
- W3 client/src/components/management/EnrollmentProofPanel.tsx만. W1 사용. 질문 생성·서명 확인 대응.
- W4 client/src/components/management/EnrollmentExceptionPanel.tsx만. W1 사용. 저장·해제 대응.
- W2~4 공통. 각 패널에서 작업 이름만 기억. state.kind unconfirmed 발생 때만 안내 활성화. 기존 오류 role=alert 본문에 W1(false) 표시. 이후 사용자가 읽기 버튼으로 조회해 ready가 되면 해당 기록과 함께 role=status data-testid=enrollment-reconciled / proof-reconciled / exception-reconciled 에 W1(true) 표시. 재조회 실패 뒤 성공에도 유지. 정상 저장·새 명령·대상 변경·패널 닫기에서는 이전 안내 제거. 자동 전송·임의 조회·민감 데이터 보관 금지. 기존 요청 검증과 권한 거부 숨김 유지. stale/invalid/missing/unavailable에는 각 원인에 맞게 짧은 복구 방법 보강. 현재 존재하는 상태만 다룬다.
- W5 client/tests/management/enrollmentRecovery.test.ts만. W1 순수 함수 6종×2단계, 작업별 구분·대조 기준·재전송 금지·확정 오인 방지 테스트. W1과 다음 문구 계약 사용. 작업명은 사전 승인, 철회, 질문 생성, 서명 확인, 예외 저장, 예외 해제. false에는 '다시 전송하지 말고', true에는 '성공 여부' 포함. W1에도 이 계약 적용.
- W6 integration/management/README.md만. 등록 운영 부분에 응답 유실 후 재조회 및 안전한 대조 방법·한계 짧게 설명. 문서 기존 흐름 유지.
- 메인 320px 합성 OIDC 환경에서 성공한 POST 응답을 잃었을 때 추가 전송 없이 GET으로 현재 상태 확인, 패널 격리·일반 성공과 구별. 실제 한글 입력기와 OS 간 테스트 별도.

## 독립 검토 반영
질문·서명은 ‘공개키 서명 확인 영역의 다시 조회’로 위치를 명시한다. 대기 중인 질문에만 만료 시각이 보인다. 기록 없음으로 만료나 미생성을 단정하지 않는다. 작업명만 보유하고 오류에서 복구 모드로 전환한다. 상위 패널 닫기·재조회 시 하위 안내를 제거한다.
