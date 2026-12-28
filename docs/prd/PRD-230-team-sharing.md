# PRD-230 조직 팀 주소록 기기 목록의 공유 범위 구분

#56 #63 기기 관리에서 여러 팀이 열람하는 설치본을 찾는다. 주소록에서 이미 열람 가능한 전체 행만 집계한다. 미공유 여부는 이 목록으로 판단할 수 없으며, 전체 등록부·개인 모드·추가 요청·권한 변경은 범위 밖이다.

- W1 client/src/components/management/shareMultiplicity.ts 단독 신설. export function countVisibleTeams(rows: ShareRows): (row: ShareRows[number]) => number. teamBookSearch.ts에서 type import. siteId/id/generation 튜플별 고유 teamId 수, 중복·동명·구분자 충돌 방지. 누락 0. 선형 집계.
- W2 client/src/components/management/teamBookSearch.ts 단독. ShareFilters에 coverage?: "single" | "multiple". W1을 이용해 기존 조건 및 페이징 적용 전 전체 제공 행 기준으로 한 팀 또는 두 팀 이상 필터. 기존 출력 형태와 정렬·옵션 유지.
- W3 client/src/components/management/TeamBookSearch.tsx 단독. 기존 KLIC 필터 그리드에 data-testid team-book-coverage select 추가. 전체(빈 값)·한 팀(single)·여러 팀(multiple). applyFilters로 초기화·더 보기 처리. countVisibleTeams(rows)로 각 행에 '조회 범위 내 N개 팀' 표시. 동일 사업장·기기·세대 기준, 필터 전 열람 가능한 공유만 집계함을 안내. 추가 요청 없음.
- W4 client/tests/management/teamBookSearch.test.ts 단독. 동일 이름·ID 중복·세대·사업장 분리·키 충돌·교집합·정렬·전체 옵션과 불변성 테스트.
- W5 client/tests/management/teamBookSearchView.test.ts 단독. SSR 선택지, 표시 문구와 첫 10건 밖의 공유 포함, grantId 비노출 검증.
- W6 integration/management/README.md 단독. 주소록의 공유 범위 필터와 한계 한 단락.
- 메인 실제 로컬 합성 OIDC Chrome 320px에서 동일 기기 두 팀, 조회자별 격리, 단일·복수와 팀 교집합, 초기화·요청 수 검증. 개인 모드 유지.
