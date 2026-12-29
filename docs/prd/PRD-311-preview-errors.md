# PRD-311 조직 정책 미리보기 실패와 복구 안내 (#73 #65)
관리 콘솔에서 초안이 잘못됐을 때와 대상이 달라졌을 때, 서버 응답을 확인할 수 없을 때를 구분해 다음 행동을 한국어로 제시한다. 초안 발행·자동 재전송·기존 접근 오류 처리 변경 금지.
- C1 client/tests/management/policyPreview.test.ts만. 기존 Vite SSR namespace로 export previewFailureMessage(code:string):string 존재와 invalid-preview, not-found, unavailable 및 미지 코드가 안내로 변환됨을 확인. 미지 코드 원문 및 내부 정보 미노출. 문구에는 각각 '초안'·'규칙', '대상'·'다시 조회', '결과'·'다시 비교' 포함. 기존 시험 유지.
- C2 client/src/components/management/PolicyPreviewPanel.tsx만. 위 export 구현. invalid-preview는 조직·그룹·기기 규칙 및 대상 수정, not-found는 현재 조회 대상 재선택, unavailable과 그 외는 서버 결과 미확인 및 잠시 뒤 다시 비교 안내. 원시 오류·기기 ID 노출 금지. 오류 시 기존 role=alert에 data-testid=policy-preview-error 추가. 응답 불일치·예외도 안전한 안내로. stale-preview와 인증 이탈 기존 처리, 결과 초기화와 사용자 수동 재시도 유지. KLIC 유지.
C1 RED 후 C2. 320px 임시 Chrome에서 실패·복구 검증.
