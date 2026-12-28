# PRD-269 구성원별 열람 기기 유무와 감사 대조 (#55 #64)
관리자가 사업장을 배정받고도 현재 조회할 등록 기기가 없는 구성원을 미배정 조회자와 구분한다. 기존 admin 전용 기기 대수 조건에서만 지원한다. 정지 포함·퇴역과 계획 제외, 범위가 선택된 경우 해당 사업장만 집계. 권한·원격 접속·개인 모드 불변.
- W1 integration/management/registry/member-scopes.mjs 단독. GET /member-scopes 선택 devicePresence=empty(0대) 또는 present(1대 이상)는 deviceCounts=1인 일반 조회만 허용. 값 누락·중복·오류, 기기·세대·공유 동시 요청은 400. unassigned=1 교집합 허용(present면 0명). 기존 기기 대수 집계 1회 재사용. 팀·ID·이름·사업장과 교집합 후 역할별 counts·페이지·커서를 계산한다. 상위 devicePresence는 요청 시에만 echo하고 커서에 조건 포함. 기존 트랜잭션과 최소 감사 반환 행수(0 포함), 감사 누락 시 실패 유지. 옵션 없는 응답 불변.
- W2 client/src/components/management/contracts.ts MemberScopeQuery.devicePresence?: "empty" | "present" 및 client/management/memberScopes.ts 단독. 허용 필드와 쿼리 직렬화, exactRecord와 echo, 모든 행의 대수 일치 및 미배정+present 총계 0 검사. 미지정 호환, 명시적 undefined·잘못된 조합 거부.
- W3 client/src/components/management/MemberScopes.tsx만. readMemberScopes의 별도 검증도 W2와 일치. 일반 관리자 화면 열람 기기 수 포함 체크 시에만 data-testid="member-scopes-presence" select 표시. 전체(빈 값·필드 생략), empty '열람 기기 없음', present '열람 기기 있음'. 체크 해제·초기화 시 필드 제거, 편집 중 과거 결과 숨김, 적용 시 첫 페이지, 팀·미배정·검색 교집합. 적용 조건과 0대는 사업장 미배정과 다를 수 있다는 설명, 접속 권한 추론 금지. 기존 KLIC 패턴과 기기별 조회 유지.
- W4 integration/management/member-device-counts.test.mjs 단독. 20+1 페이지·필터 전환 커서 차단, 배정된 빈 사업장과 미배정, 선택 사업장·팀·정지, 권한 403·잘못된 조합, 빈 결과 0건과 감사 실패 시 무응답 검증. 기존 fixture 활용.
- W5 client/management/memberDeviceCounts.test.ts 및 client/tests/management/memberDeviceCounts.test.ts 단독. 옵션 요청과 응답 변조 거부·구형 호환·기기별 거부·별도 reader·미배정 모순 검증. 실제 클릭은 메인.
- W6 integration/management/README.md만. 사용법과 집계 범위, 기기 없음과 사업장 미배정 차이, 페이지별 기존 감사 범위와 한계 기록.
- 메인 320px 합성 OIDC Chrome에서 실제 설정과 DB 감사, 팀·사업장·미배정·초기화와 조회자 거부. 디렉터리 연동과 중앙 감사 보관은 별도.
