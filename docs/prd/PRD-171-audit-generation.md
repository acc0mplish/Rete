# PRD-171 · 팀 주소록 공유 이력을 기기와 등록 세대로 조회 (#64 #63)
같은 ID로 재설치한 기기의 과거 공유·회수 기록과 현재 세대 기록을 분리한다. 관리자 조직 탭과 기기 상세에서 기존 감사 조회를 좁힌다. 기본값은 전체 세대. 현재 공유 유효 여부·접속·사용 증명이 아니며 기존 사업장 범위, 감사 기록, 권한, 개인 사용, 미리보기 및 변경 절차 유지.
- GET team-book-audit에 선택적 generation 추가. device 필수인 양의 안전 정수 1~9007199254740991, 쿼리는 앞 0 없는 ASCII 십진 정수. 빈 값·중복·공백·지수·부호·소수 거부. 선택 시 응답 최상위 generation 숫자와 모든 행 동일. 미선택이면 해당 최상위 키 생략, 기존 계약 유지. 과거 세대는 현재 등록부와 결합하지 않는다. 서버에서 페이지·총계 전 동일 ID·세대·팀·작업·허용 사업장 교집합, 커서에 조건 결속.
- W1 integration/management/registry/team-book-audit.mjs 단독. 위 조회 구현, 기존 grant 쌍 일관성·감사 쓰기·커서·권한 유지.
- W2 integration/management/team-book-audit.test.mjs 단독. 같은 ID 세대 변경, 숫자 경계, 조회자·권한·기존 계약, 팀·작업 교집합·20+1 및 필터 변경 커서 거부·감사 검증.
- W3 client/src/components/management/contracts.ts의 TeamBookAuditQuery readonly generation?:number, client/management/teamBookAudit.ts 단독. 기존 형식 정확히 유지. 선택 시 generation을 쿼리에 포함하고 정확한 응답 키·값·각 행 확인. 명시적 undefined/null과 기기 없는 세대 거부. 기존 경로 순서 보존.
- W4 client/management/teamBookAudit.test.ts 단독. 경로·엄격 키·에코 누락/추가·다른 세대 혼입·기기 없는 세대·숫자·기존 호환 회귀.
- W5 client/src/components/management/TeamBookAudit.tsx 단독. 두 화면에 등록 세대 선택 입력 type=text inputMode=numeric data-testid team-audit-generation. 빈칸 전체, 잘못된 값·기기 누락은 안내 및 제출 차단, 자동으로 범위 넓히지 않음. 상세는 고정 기기 유지, '현재 세대만' type button data-testid team-audit-current 로 세대 초안 채우고 적용은 명시적. 편집 시 이전 결과 제거, 적용·초기화·재시도·페이지·새로고침 일관성. 기존 '다른 세대의 기록도 표시' 안내는 조건별로 조정. readTeamBookAudit에서도 기기·세대 검증, 응답 echo와 행 일치 강제. KLIC 기존 필드와 320px 준수.
- W6 client/tests/management/teamBookAudit.test.ts 단독. 기존 readTeamBookAudit 대상 고정 기기 우선, 세대 전송 및 페이지·부정 응답·기기 없이 세대 조회 불가·권한 오류 회귀.
메인은 320px 합성 Chrome OIDC에서 고정 기기·현재 및 과거 세대·조직 탭·초기화·비정상 입력과 필터 유지, 관리 서버·콘솔 테스트 및 타입 검증.
