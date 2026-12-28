# PRD-232 퇴역 설치본 세대 대조

#56 #58 관리자가 교체·퇴역한 기기를 ID와 마지막 퇴역 세대로 찾고 이전 등록 이력을 별도로 확인한다. 관리 대상이나 권한은 변경하지 않는다. 개인 모드 유지.

- W1 integration/management/registry/retired.mjs 단독. GET /retired 선택 generation=양의 안전 정수. 선행 0·부호·지수·빈값·중복·공백·비ASCII·안전 정수 초과는 400. 현재 퇴역 행 generation과 정확히 일치해야 하며 검색·사업장·KST 날짜 교집합, 전체 수와 페이징 전 적용. 같은 결과라도 커서에 조건 결속. 지정한 경우에만 응답 최상위 generation 숫자 포함. 이력 필터링 금지.
- W2 integration/management/retired.test.mjs 및 integration/management/README.md 단독. 실제 DB 교체/다른 세대, 이력, 20+1과 커서 조건 혼용, 잘못된 값·권한·기존 쿼리 호환 테스트와 문서.
- W3 client/src/components/management/contracts.ts의 RetiredQuery 및 RetiredPage에 readonly generation?: number, client/management/{retired.ts,inventory.ts} 단독. 양의 안전 정수만 전송. 응답 조건 누락·과잉·불일치 및 다른 세대 행 거부. 미지정 기존 4필드 보존.
- W4 client/src/components/management/{RetiredInventory.tsx,useRetiredInventory.ts,retired.css} 단독. KLIC 기존 스타일의 퇴역 세대 입력 data-testid retired-generation, 빈값 전체. buildRetiredFilters 마지막 인자 generation 문자열 기본 빈값 추가. 잘못된 입력은 날짜 오류와 분리하고 요청 차단. 적용 조건 표시·페이지 이동·초기화·재시도와 기존 이력 선택 보존. 어댑터 외 응답도 요청 세대 확인.
- W5 client/management/retiredGeneration.test.ts 신설 단독. 실제 inventory.listRetired 직렬화와 정상·위조·오류·구버전·비동기 요청 스냅샷 테스트.
- W6 client/tests/management/retired.test.ts 단독. buildRetiredFilters 다섯째 문자열 세대 입력과 KST 날짜 조합·경계·잘못된 값·생략 회귀.
- 메인 합성 HTTPS OIDC Chrome 320px, 두 세대·권한·20+1·교집합·초기화 확인. 오프라인 회수와 실제 키 교체는 별도.
