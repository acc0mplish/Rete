# PRD-124 조직 기기 목록의 데스크톱 빌드 변화 검색 (#61 #70 #60 #62 #71 #101)
관리자가 현재 등록 결속에서 서버가 수락한 최근 두 보고의 빌드 근거를 대조하고 상세로 이동한다. 과거 보고라 정지·지연·수집 장애도 포함. 업데이트 성공·사용 권한·실시간 상태 추정 금지. 개인·조회자·서비스·기본 응답 유지.
- 관리자 GET clients?desktopChange=version|profile|terminal|microphone|incomparable. 버전 문자열(메타데이터 포함), profile, terminalExcluded, microphoneExcluded 차이 각각 독립. 두 근거가 모두 있고 OS 동일할 때만 비교, 수락 순번 공백 허용. 누락·미수집·첫 보고·미보고·OS 다름은 incomparable. 이전 근거 보간 금지. 동일하면 어느 조건에도 미포함. 빈 값·중복·기타 값 400 invalid-query, 조회자 403. 필터 지정 시만 page 및 각 item에 동일 desktopChange, planned=0. 원문·순번 등 노출 금지. 다른 필터와 교집합. 필터 적용 뒤 출처·정지·기능·버전·상태 집계, 기존 상세와 기기 선택 유지.
- W1 integration/management/registry/{desktop-changes.mjs,reports.mjs,desktop-build.mjs} 단독. export function createDesktopChanges(db) returns (candidates,condition)=>Map(id,[binding,sequence]) in desktop-changes.mjs. candidates는 findPreviewTargets가 반환한 허용 행. 일괄 SQL로 대상별 최신 두 건만 읽고 PRD-122의 무결성 검증 재사용. SQL NULL 이행, 같은 세대 이동 후 received_at null, 현재 빌드 일치, 기능 충돌, 손상 503. 기기별 반복 쿼리 금지.
- W2 integration/management/registry.mjs 및 registry/page.mjs 단독. W1 연결 및 권한·검증·집계·DTO. 정책 필터 뒤 versionSource 집계 전 적용. 일치 대상 binding·sequence 정렬 스냅샷 커서 결속. 동일 밀리초 변경도 거부. 미지정 기존 계약 유지.
- W3 integration/management/desktop-changes.test.mjs 단독. 실제 SQLite 네 조건·동시 변경·불가·누락·OS·세대·이동·공백·정지·손상·필터·권한·커서 경계 회귀. 기존 policy-changes.test.mjs 참고.
- W4 client/src/components/management/{contracts.ts,querySelection.ts,ManagementShell.tsx} 및 client/management/inventory.ts 단독. export const DESKTOP_CHANGES=["version","profile","terminal","microphone","incomparable"] as const 및 DesktopChange 타입. optional desktopChange 필터·page·row, null 필터 생략, URL, 응답 일치·planned 검증·수집 선택 전 페이지 검증 및 권한 상실·오류 시 초기화. 기존 정책 검증 경로 활용 가능. policyAvailable로 관리자 범위 통일.
- W5 client/src/components/management/{ManagementHome.tsx,DesktopChangeFilter.tsx,desktopChangeFilter.css} 단독. 관리자 policyAvailable에서만 KLIC 320px select data-testid=desktop-change-filter, 기본 빈 값, 초기화·필터 교집합, 행 data-testid=device-desktop-change. 조회 기준 및 한계 안내, 선택 조건과 일치한 행만 표시. export function DesktopChangeFilter({value,onChange}) value?:DesktopChange|null, onChange:(value:DesktopChange|null)=>void. D1 라벨 사용.
- W6 client/management/desktopChangeFilter.test.ts 단독. 기존 policyFilter.test.ts 참고. 합성 전송·미지정·오류·응답 위조·전체 선택 다중 페이지 불일치와 권한 변경 회귀. 공개 getDevice가 아닌 listClients 및 collectSelection 호출.
- D1 client/src/components/management/filterLabels.ts 단독. export const DESKTOP_CHANGE_LABELS:Readonly<Record<DesktopChange,string>> 다섯 한글 라벨.
- D2 client/src/components/management/activeFilters.ts 단독. policyAvailable일 때 desktopChange 칩과 해제. D1 라벨 사용.
- D3 integration/management/README.md 단독. 필터 용도와 조합, 권한·판정 한계 한국어 안내.
- D4 client/tests/management/desktopChangeFilter.test.ts 단독. W5 컴포넌트 Vite SSR 검사. 기본과 다섯 값, 접근성 및 한글 표시 검증.
- 메인 합성 OIDC·mTLS Chrome 320px 선택과 상세, 미리보기·일반 조회자 격리, 기존 이력과 정책, 타입 및 독립 검토 2건.

## 검토 반영
- W2 integration/management/server/http.mjs 허용 목록과 검증 추가. W3 validClientQuery와 registry 양쪽 조합 검증. 메인은 실제 HTTPS 경유 회귀 검증.
- W5 list.css의 좁은 화면 폭 제한 고려. select에 aria-label="데스크톱 빌드 변화" 및 aria-describedby 지정. D4 검사도 같은 계약 사용.
