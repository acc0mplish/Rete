# PRD-316 사전 승인 지문 대조와 철회 범위 안내 (#73 #56)
관리자가 별도 경로의 지문을 넣었을 때 형식 오류와 지문 불일치를 구별한다. 일치해도 직접 승인 전까지 요청 금지. 철회 시 영향을 확인하고 취소 가능. 개인 화면 불변.
B1 implement-xhigh는 client/tests/management/enrollmentFingerprint.test.ts만. 새 순수 함수 enrollmentFingerprint(input:string,expected:string):"empty"|"invalid"|"different"|"match" 검증. 빈 입력, 소문자 64자리 한정, 대문자·공백·개행·과소·초과·비정상 기대값 거부, 불일치, 일치. node:test.
B2 core-xhigh는 client/src/components/management/enrollmentFingerprint.ts, EnrollmentReviewPanel.tsx, enrollmentReview.css만. 위 함수 export. pending 입력에 useId 설명 연결, aria-invalid와 role=status data-testid=enrollment-fingerprint-feedback. 빈 입력은 별도 경로 확인 안내. 형식은 '소문자'와 '64', 불일치는 '일치하지'와 별도 경로 재확인, 일치는 '일치'와 직접 승인 필요 안내. 원문 반복·자동 수정 금지. 기존 enrollmentReviewCommand 검증 유지. 철회 확인 영역에 자산 ID와 지문 끝 12자리, 철회는 이미 등록된 기기의 세션 종료 확인이 아님을 명시. 확인·취소 유지. KLIC 계층만 사용.
메인 임시 OIDC 320px 확인.
검토 반영. 메인이 320px 임시 조직 화면에서 지문 일치 후 직접 승인 전 및 철회 취소 시 POST 0건 검증.
