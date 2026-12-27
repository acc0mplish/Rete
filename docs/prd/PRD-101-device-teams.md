# PRD-101 설치본 조회자와 사용자 팀 대조 (#63 #55 #62 #64 #101)
조직 관리자가 기기 상세의 기존 조회자 목록에서 사용자 팀을 선택해 현재 조회 근거와 복수 소속을 대조한다. 팀은 표시·분류 전용이며 권한을 부여하지 않는다. 개인 모드, 운영 설정, 원격 제어, 인증과 기기 그룹 변경 없음.
- PRD-100의 device와 team 동시 지정 금지를 이번 범위에서 해제. GET member-scopes에서 기존 유효한 device, generation, site 세트와 team=*, ~, 팀 ID를 함께 허용. 관리자가 명시적으로 켰을 때만 일반 팀 조회와 같은 팀 카탈로그·조건·행 소속, 기존 기기 응답의 device·generation과 사업장 최소화 유지. 다른 사업장 구성원은 팀만으로 노출 금지. 선택 역할 전 집계는 해당 사업장·팀·ID 교집합 기준. 세대·사업장·결속 불일치 404, 잘못된 쿼리 400, 비관리자 403. 감사 실패 시 결과 금지. 다른 기기·일반 목록·팀 사이 커서 혼용 금지. 기본 응답 불변.
- W1 integration/management/registry/member-scopes.mjs 및 integration/management/README.md. 기존 조건·결속 검증과 커서 재사용. 변경 최소화.
- W2 integration/management/member-teams.test.mjs 및 필요 시 새 device-teams.test.mjs. 기존 거부 테스트 변경, 결속·권한·최소화·교집합·20+1·커서·감사 실패 회귀.
- W3 client/management/memberScopes.ts 및 memberTeams.test.ts. 결합 쿼리와 정확 응답 필드 검증, 오류·최소화·기존 모드 회귀.
- W4 client/src/components/management/MemberScopes.tsx 및 client/tests/management/memberTeams.test.ts. 기기 상세에서도 기본 꺼진 팀 표시, 기존 KLIC UI 재사용. 기기와 조회 근거 고정, 초기화·편집·오류·기기 전환 시 이전 데이터 노출 방지, 팀 조건 포함 집계와 분류 전용 안내. SSR·읽기 검증 회귀.
- 메인 합성 OIDC Chrome 320px·기존 조회·개인/미리보기 회귀와 통합.

## 사전 검토 반영
메인 320px Chrome에서 기본 꺼짐, 전체·미소속·팀 ID와 조회 근거, 20+1 이후 변경·초기화 시 첫 페이지, 편집·404·전환·지연 응답 시 이전 행과 집계 제거 검증.
