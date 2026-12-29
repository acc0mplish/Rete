# PRD-314 조직 콘솔 조회 복구 안내 (#73)
C1 sol-implement-5는 client/tests/management/readRecovery.test.ts만. 새 순수 함수 readRecovery(code:string, expired:boolean):string 검증. expired 우선 '첫 페이지', invalid-query '조회 조건', unavailable 및 미지 코드 '잠시 후' 포함. 미지 코드 원문 미노출. node:test로 직접 import.
C2 sol-implement-6는 client/src/components/management/readRecovery.ts와 TeamBookAudit.tsx EnrollmentAudit.tsx DeviceApprovalHistory.tsx RetiredInventory.tsx만. 위 공통 함수를 네 화면 role=alert에 추가. 기존 제목·버튼·오류 판정·인증 이탈 유지. 첫 페이지부터 다시 조회, 조건 수정 후 조회, 일시적 오류일 수 있으므로 연결 확인 후 잠시 후 재시도 안내를 구분. 자동 재시도나 원인 단정 금지. KLIC 계층 유지. 개인 화면 불변.
검토 반영. 세 번째 선택 인자 editable=true 추가. DeviceApprovalHistory만 false 전달. false + invalid-query이면 조건 수정 지시 없이 기기 목록에서 대상을 다시 선택하도록 '기기 목록' 안내. C1은 false 동작도 검증. 메인이 4개 화면 연결 및 수동 재시도 검수.
