# PRD-288 활성 설치본의 조직·인증서 이력 대조 (#56 #58 #59)
기동 시점 검증 이후 DB의 조직 행이나 해당 인증서 사용 이력이 사라졌는데 설치본이 계속 보고하거나 점유하는 상황을 차단한다. 현재 설치본에 대한 관리 경로만 대상으로 하며 독립 백업 증명·폐기 목록·원격 세션 회수 완료를 주장하지 않는다.
- W1 integration/management/registry/binding-integrity.mjs만. export function createActiveBindingGuard(db, organizationId) 반환 함수 (saved) => void. 미리 준비한 조회로 organization 단일 행 singleton=1과 id, used_certificate에 saved.fingerprint의 존재를 매번 대조. 전체 인증서 순회 금지. 저장 근거 누락·불일치 시 fail(503,'unavailable'). 기동 검증 보존.
- W2 integration/management/registry.mjs만. W1 생성, requireReportBinding 기존 기기·인증서·세대·사업장 403 검사 후 guard 실행. 준비 확인·점유·보고 모두 포함. reportLease는 settle 후 최종 findBound에서 id·세대·지문·사업장·binding·보고 정지와 report_control_revision 불변 및 W1 재검증, report도 기존 stored 최종 대조에 같은 항목 및 W1 추가. 쓰기 중 이상 503 전체 롤백. 기존 정지 readiness 응답과 개인 모드 유지. 오류에 식별자 노출 금지.
- W3 integration/management/binding-reconcile.test.mjs만. 실행 중 조직 행 삭제·변경 및 해당 인증서 사용 이력 누락 시 올바른 설치본의 reportReadiness·report·reportLease가 모두 503으로 실패하고 복구 뒤 동일 요청 가능함을 검증. 먼저 기존 잘못된 인증서·세대 403 보존. 독립 합성 fixture.
- W4 integration/management/report-lease.test.mjs만. 점유 INSERT 이후 조직·사용 이력·보고 정지 상태 변조를 각각 실제 SQLite trigger로 재현. 503, 점유와 감사·관련 상태 전체 롤백 및 동일 요청 재시도 확인. 기존 fixture 활용.
- W5 integration/management/first-receipt.test.mjs만. 후속 보고 report_history INSERT 이후 조직·사용 이력·보고 정지 상태 변경 각각 503 전체 롤백, 동일 순번 재시도와 첫 수신 보존 검증.
- W6 integration/management/README.md만. 기동 이후 설치본 3경로 대조, 403과 503 구분, 관련 운영 복구와 한계 설명.
단계 A W3·4·5 fixture만, 메인 원본 해시와 실패 확인 후 단계 B W1·2·6. 메인 임시 HTTPS mTLS에서 이전 세대 및 이력 누락과 복구 확인. 스키마·외부 설정 변경 없음.
검토 반영. W4와 W5는 정지 상태 0을 유지한 채 report_control revision만 바꾸는 별도 경우도 추가한다. 미리 정상 행을 만들고 전체 롤백·동일 요청 재시도를 검증한다.
원본 검증 반영. W4 4건은 기존 lease-write의 total_changes 검사가 먼저 일반 Error를 던진다. W2는 reportLease 쓰기와 settle을 try/finally로 감싸 예외 시에도 트랜잭션 내 최종 상태를 대조한다. 결속 불일치 시 명시적 503, 그 외 기존 오류 그대로 유지. 기존 쓰기 검증을 약화하지 않는다.
