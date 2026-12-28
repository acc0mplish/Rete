# PRD-236 조직 구성원별 열람 가능한 기기 수

#55 #56 조직 관리자는 구성원 목록에서 사업장 배정이 실제로 몇 대의 등록 기기를 열람할 수 있게 하는지 확인한다. 팀이나 접속 권한과 별개다. 개인 모드·권한·세션 변경 없음.

- W1 integration/management/registry.mjs 및 registry/member-scopes.mjs 단독. readScopedDevices 주입. 일반 목록 GET /member-scopes 선택 deviceCounts=1만 허용, 중복·오류·device/generation/grant 동시 400. 관리자만 기존 감사 트랜잭션 안에서 현행 기기를 한 번 읽어 사업장별 수 집계. 사업장 검색 시 해당 사업장만, 미지정 시 관리자 전체·조회자 배정 사업장 합·미배정 0. 정지 포함 계획/퇴역 제외. 응답 최상위 deviceCounts:true와 각 item.deviceCount 숫자는 요청 시에만 포함. 커서에 옵션 및 범위별 집계 결속. 팀·미배정·이름 필터 유지.
- W2 client/src/components/management/contracts.ts MemberScopeQuery.deviceCounts?: true 및 MemberScopeItem.deviceCount?: number, client/management/memberScopes.ts 단독. W1 요청·응답 엄격 검증과 직렬화. 누락·과잉·잘못된 숫자·미배정 양수·기기별 요청 거부. 기존 미요청 계약 유지.
- W3 client/src/components/management/MemberScopes.tsx 단독. 일반 목록만 기존 KLIC 스타일 체크박스 data-testid member-scopes-device-counts '열람 기기 수 포함'. 적용·초기화·팀 전환·페이지 유지, 해제 시 필드 삭제. readMemberScopes에서 요청 응답 조건과 행 숫자 및 미배정 0 재검증. 행별 data-testid member-scopes-device-count '열람 기기 N대'. 적용 범위(선택 사업장 또는 각 구성원의 전체 배정 범위), 조회 시점 등록 기기·접속 권한 아님 안내.
- W4 integration/management/member-device-counts.test.mjs 신설 및 integration/management/README.md 단독. 관리자·조회자·미배정·다중 사업장·팀·페이지와 커서 혼용, 권한·필터 거부·감사, 기존 호환 테스트와 문서.
- W5 client/management/memberDeviceCounts.test.ts 신설 단독. 어댑터 실제 직렬화 및 정상·오류·위조·옵션 미사용·팀·미배정 회귀.
- W6 client/tests/management/memberDeviceCounts.test.ts 신설 단독. 실제 readMemberScopes 경로의 정상·위조·미배정·기기 조회 격리 검증.
- 메인 합성 OIDC Chrome 320px 다중 사업장·관리자·조회자·미배정·2페이지·초기화 확인. 세션 실행 및 역할 편집은 별도.
