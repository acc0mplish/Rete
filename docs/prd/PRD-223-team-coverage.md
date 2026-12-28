# PRD-223 · 팀 공유와 사업장 조회 범위 대조

#55 #63 관리자가 기기 상세에서 팀 공유 조회자 목록을 열면 팀 소속 조회자 중 해당 사업장 배정·다른 사업장만 배정·사업장 미배정 인원을 구분한다. 인원 단위이며 관리자는 제외한다. 기존 현재 공유·조직·기기·세대·사업장·팀 권한·감사 검증과 만료·회수 동작을 유지한다. 조회 범위 밖 구성원 ID·이름·사업장 목록은 추가로 보내지 않는다. 개인 모드·실행 권한 변경 없음.

- W1 integration/management/server.mjs와 registry/member-scopes.mjs 단독. GET member-scopes에 단일 X-Rete-Share-Coverage: 1만 선택 허용. 기존 관리자 검사 뒤 비정상 헤더 또는 grant 없는 사용 400 invalid-query. 헤더 없으면 기존 두 인자·응답 유지, 있으면 registry.memberScopes(member,params,true). withActiveGrant 검증 안에서 해당 팀 전체 viewer만 고유 집계. 최상위 coverage:{total,otherSites,unassigned}, total=counts.viewer+otherSites+unassigned. 대상 사업장 포함 시 다른 사업장도 있어도 counts.viewer에만 포함. 무배정만 unassigned, 나머지 제외는 otherSites. 전체 분모 페이지 간 유지, 커서에 옵션과 집계 결속. 기존 항목·감사 유지.
- W2 client/src/components/management/contracts.ts, client/management/inventory.ts와 memberScopes.ts 단독. MemberScopePage에 readonly coverage?:{readonly total:number; readonly otherSites:number; readonly unassigned:number}. listMemberScopes에서 유효 grant 요청에만 위 헤더 전송. 기존 get의 detailOptions 타입 확장 권장. validMemberScopePage는 grant일 때만 이 선택 필드를 허용하며 정확한 키·음수 없는 안전 정수·합계 일치 확인. 구형 서버 생략 허용. 요청 쿼리 불변.
- W3 client/src/components/management/ShareReaderList.tsx와 shareReaders.ts 단독. readShareViewers에서도 coverage 존재 시 합계·정확 키와 타입 재검증. grant 일치한 페이지에만 KLIC 기존 스타일의 data-testid share-readers-coverage 영역. ‘팀 조회자 전체 N명 · 해당 사업장 N명 · 다른 사업장만 N명 · 사업장 미배정 N명’과 관리자 제외·팀 가입만으로 조회 불가 안내. 생략 시 기존 화면 유지. 정지·만료·오류·권한 처리 보존.
- W4 integration/management/share-grant-readers.test.mjs와 server.test.mjs 단독. 실제 registry 20+1과 다른 사업장·미배정·복수 사업장·관리자 제외, 커서 혼용·회수·권한·미지원 계약, HTTPS 헤더 형식·중복·grant 필요성 검사. 기존 검증 유지.
- W5 client/management/memberScopes.test.ts와 client/tests/management/shareReaders.test.ts 단독. 실제 어댑터 헤더 유무, 정상·구 서버·부정확한 합계·추가 키·일반 응답 거부, view 모델 검사.
- W6 client/tests/management/shareReaderView.test.ts와 integration/management/README.md 단독. 실제 SSR 전체 인원과 2페이지, 구형 응답, 한계 문서화.
- 메인 OIDC 320px Chrome 두 팀, 20+1과 회수 후 404, 기존 조회자 권한·정보 격리 확인. 위임·복구함 및 부서 역할 편집은 별도.
