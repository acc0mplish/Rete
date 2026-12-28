# PRD-190 · 등록 세대별 공유 당시 사업장 조회

#56 #63 #64. 조직 관리자에게 동일 기기의 사업장 이전과 재등록 전후 팀 공유·회수 이력을 당시 사업장 기준으로 나눠 제공한다. 현재 등록부의 사업장으로 과거 기록을 바꾸지 않는다. 조회 범위는 현재 허용된 사업장으로 제한한다. 이력은 현재 권한·신뢰 폐기 증명이 아니다. 공유·변경·위임 API, 개인 사용과 미리보기는 그대로 둔다.

- W1 integration/management/registry/team-book-audit.mjs 단독. GET team-book-audit 선택 site 파라미터, 미지정 시 기존 형식 그대로. 중복·빈칸·공백뿐·현재 allowed 외 사업장은 모두 400 invalid-query, 관리자 검사 우선. 허용된 사업장 문자열 원문(앞뒤 공백·한글·+·& 포함) 그대로 사용. 조회 당시 site_id와 일치하는 행만 기존 필터와 교집합 후 전체 수와 페이지 계산. 응답 최상위 site는 지정 시에만 정확한 원문. 커서에 조건 결속(동일 행이어도 변경 거부). 기존 쌍 검증·감사·권한 유지.
- W2 integration/management/team-audit-site.test.mjs 단독. 임시 SQLite createRegistry 기존 시험 참고. 허용 범위, 이전 사업장과 재등록 세대 구분, 특수문자, 다른 조건 교집합, 20+1 페이지, 동일 결과라도 커서 필터 변경 거부, 비관리자·미허용·중복·감사 쓰기 실패 회귀.
- W3 client/src/components/management/contracts.ts의 TeamBookAuditQuery에 readonly site?:string 추가 및 client/management/teamBookAudit.ts 단독. 기존 경로 유지, 지정 시 generation 뒤 마지막 site 파라미터 URLSearchParams로 보존. 명시적 undefined/null·공백뿐 거부, 문자열은 자르지 않는다. 전체 키·에코·각 행 siteId 검사. 세대 유무 조합 4종 지원.
- W4 client/management/teamBookAudit.test.ts 단독. W3 실제 함수로 URL 문자 보존, 4종 조합, 잘못된 값, 누락·잘못된 응답·행 혼입 거부, 기본값 회귀 검증.
- W5 client/src/components/management/TeamBookAudit.tsx 단독. 조직 탭과 상세 공통 기존 KLIC 필터에 select data-testid team-audit-site, 레이블 공유 당시 사업장, 빈 값 전체 사업장. session.scope.sites의 라벨과 ID로 구분. 원문을 보존하고 전체는 키 생략. 수정 시 숨김·명시 적용·페이지·새로고침·초기화·범위 변경 기존 규칙. readTeamBookAudit은 세션 범위 외·명시 undefined 등 무효 site 전송 금지, 응답 site 키 존재/원문 및 각 행 siteId 불일치 거부. 현재 사업장이나 실제 접근 권한을 뜻하지 않음을 안내.
- W6 client/tests/management/teamBookAudit.test.ts 및 integration/management/README.md. readTeamBookAudit 무효 조건 미전송·잘못된 응답 거부·세대 조합·기존 호환 검증 및 관리자 안내.
- 메인 합성 HTTPS OIDC Chrome 320px으로 실제 사업장 및 세대 변경 전후 공유·회수, 조회자 차단, 특수문자·초기화·미리보기 격리 확인. 운영 계정이나 실제 기기 사용 없음.
