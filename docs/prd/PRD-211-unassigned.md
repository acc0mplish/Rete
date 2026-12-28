# PRD-211 · 팀별 사업장 미배정 조회자 찾기

#55 #63 조직 관리자 전용 구성원 조회 범위 화면. 사업장 배정이 없는 조회자를 전체 페이지에서 찾아 팀·이름·내부 ID로 좁힌다. 팀 가입과 기기 열람은 별개다. 읽기 전용이며 역할 변경·외부 동기화·공유 위임·개인 모드·기기별 조회 흐름은 변경하지 않는다.

- W1 integration/management/registry/member-scopes.mjs 단독. 선택 쿼리 unassigned=1은 role=viewer 필수, site/device/generation/grant 금지, 중복·오류 400. 팀·이름·ID 교집합, viewer 및 siteIds 빈 배열만 카운트·페이징 전에 선택, admin 0. 커서 바인딩에 전용 태그 추가, 응답에 unassigned:true 옵션 사용 시에만 포함. 기존 감사·권한 유지.
- W2 client/src/components/management/contracts.ts 및 client/management/memberScopes.ts 단독. MemberScopeQuery에 readonly unassigned?: true. W1 요청·응답 엄격 검증 및 직렬화, 응답 표식 불일치·배정된 행·관리자 수 거부. 미사용 기존 계약 유지.
- W3 client/src/components/management/MemberScopes.tsx 단독. 일반 목록만 체크박스 ‘사업장 미배정 조회자만’ data-testid member-scopes-unassigned. 선택 시 draft role viewer/siteId null 고정·해당 두 입력 비활성화. 해제 시 옵션 제거 및 전체 역할로 복귀. 적용 및 초기화·팀 필터·페이지 이동 유지. 응답 표식·행·관리자 수 재검증. 결과에 적용 조건 명시. KLIC 기존 스타일 재사용.
- W4 integration/management/member-unassigned.test.mjs 신규 서버 동작 테스트. 20명 초과, 팀 교집합, 커서 혼용, 권한 및 오류 검증.
- W5 client/management/memberUnassigned.test.ts 신규 어댑터 테스트. 정상·잘못된 요청·응답, 옵션 누락·과잉·기존 동작 검증.
- W6 client/tests/management/memberUnassigned.test.ts 신규 실제 readMemberScopes 테스트. 위조 응답과 정상·팀·편집 외 경로 검증.
- 메인 합성 OIDC Chrome 320px에서 미배정 조회자 두 페이지, 팀 교집합, 초기화, 조회자 격리 검증. 개인 모드 변경 없음. 선행 게이트 해제나 이슈 종료 근거로 사용하지 않는다.
