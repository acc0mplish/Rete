# PRD-344 · 조직 신뢰 교체 점검 화면

#56 #57 #59 #73 · 조직 관리 화면에서 현재 조직 등록 키 교체의 기기별 보고를 비교한다. 개인 모드 및 기존 서버 설정은 그대로 유지한다. PRD-343의 API 계약을 함께 따른다.

## 사용자 흐름

- 현재 조직을 관리할 권한이 있을 때만 조직 관리 화면에 ‘조직 신뢰 교체 점검’을 표시한다. 펼칠 때 한 번만 조회한다. 로그인, 조직 화면 진입, 포커스 복귀만으로 새 조회를 시작하지 않는다. 닫으면 결과를 지우고 요청을 취소한다. 조회 중 이전 자료를 표시하지 않는다. 관리자 세션·권한 범위가 바뀌면 이전 자료와 지연된 응답·401을 폐기한다. 오류 시 기존 인증·권한 복구 흐름을 적용하고 재시도 수단을 제공한다.
- 미설정, 등록 기기 0대, 조회 실패, 범위 변경을 구별한다. 설정됐으면 기준 번호, 응답 기준 시각, 전체 수와 일곱 상태별 수를 표시한다. 기기 ID 순으로 20대씩 이전·다음 조회를 지원한다. 기기 ID·사업장 ID·등록 세대·상태·근거 수신 시각을 표시한다. 각 조회는 별도 시점이다. 기준 번호가 바뀌면 기존 목록을 폐기하고 첫 페이지에서 다시 확인한다.
- target은 ‘새 키 보고’, previous는 ‘이전 키 보고’, unexpected는 ‘다른 키 보고’, unreported는 ‘미확인’, stale은 ‘보고 오래됨’, suspended는 ‘보고 정지’, outage는 ‘수집 장애’다. 다른 키의 경우 승인된 조직 등록 경로부터 다시 확인하도록 안내한다. 키가 일치해도 서명 검증·독립 승인·기존 키 폐기나 세션 종료가 완료됐다고 안내하지 않는다. 중계 지문과 조직 키의 차이를 표시한다. 키·서명·파일 경로·세션 내용은 표시하지 않는다.
- GET /api/management/trust-rollout은 offset=0이면 쿼리를 생략하고 그 외에는 ?offset=20 형태로 요청한다. 반환은 정확히 {scopeRevision,asOf,revision,counts,total,offset,items}다. counts는 위 7개 키의 음이 아닌 안전 정수이며 합계는 total과 같다. revision은 양의 안전 정수다. null인 경우 모든 수가 0이고 items는 비어야 한다. items는 남은 수와 20 중 작은 수이며 각 행은 {id,site,generation,status,receivedAt}이다. id는 영숫자·밑줄·하이픈 1~64자, site는 비어 있지 않은 문자열, generation은 양의 안전 정수다. 날짜는 UTC 밀리초 표준 ISO 8601이다. 시각이 null인 상태는 unreported·suspended·outage뿐이다. 180초 초과는 stale만 가능하며 미래는 거부한다. 잘못된 범위·숫자·순서·페이지 크기·중복·여분 필드·행과 집계의 모순은 페이지 전체를 거부한다.
- KLIC 기존 4계층 디자인과 관리 화면을 따른다. 320px·200% 확대·키보드 조작 및 긴 ID를 확인한다. 색상 외에 한국어 상태명과 조치 안내를 제시한다. 명시적인 조회만 사용한다.

## 파일 소유권

- B1은 client/management/inventory.ts, trustRollout.ts, trustRolloutValidation.ts와 client/src/components/management/contracts.ts, trustRolloutTypes.ts만 소유한다. 기존 inventory에 getTrustRollout?(offset: number, options: { scopeRevision: ScopeRevision, signal: AbortSignal })를 추가하고 기존 결과 형식을 따른다. trustRolloutTypes.ts에서 TrustRolloutPage, TrustRolloutRow, TrustRolloutStatus를 내보낸다.
- B2는 ManagementShell.tsx, OrganizationView.tsx, TrustRollout.tsx만 소유한다. 접기·펼치기, 조회·폐기·페이지 전환, 세션 복구와 사용자 안내를 맡고 trustRollout.css를 가져온다. D3의 TrustRolloutRows를 사용한다.
- D3은 TrustRolloutRows.tsx와 trustRollout.css만 담당한다. TrustRolloutRows({page}:{page:TrustRolloutPage})에서 7개 상태 수와 행·수신 시간을 렌더링한다. 나머지 서식은 기존 관리 화면을 사용한다. CSS는 .mgmt-trust-rollout 아래로 제한한다. B2가 외부 section에 해당 클래스를 지정한다.
- B3은 client/management/trustRollout.test.ts만 담당한다. 기존 inventory를 통해 공개 경로·세션·쿼리·부정 입력·집계·무효 상태를 시험한다. 시험 전용 훅은 추가하지 않는다.
- 테스트 식별자는 trust-rollout-toggle, trust-rollout, trust-rollout-refresh, trust-rollout-prev, trust-rollout-next, trust-rollout-row다. 실제 브라우저에서 미설정·관리자·조회자, 페이지·새로고침·거절·권한 회수·포커스를 검증한다. 새 파일은 각각 200줄 이내다.

## 독립 검토 반영

- B2는 기존 세션 키와 sessionRevision(있을 때)을 모두 포함해 요청 수명을 제어한다. sessionRevision의 원문은 화면·로그에 노출하지 않는다. 같은 관리자 재로그인 후 기존 진행 중 요청의 늦은 401과 정상 응답을 모두 폐기하며, 단순 포커스 재확인 때 같은 세션의 열린 상태를 유지한다. 재로그인과 권한 회수를 브라우저에서 시험한다.
- 표본 생성 시간과 서버 수신 시각을 구분한다. 관리 화면의 180초 기준은 수신 시각을 비교한다. 조회 시점의 자료임을 표시한다. 이전에 확인한 자료로 폐기를 실행할 수 없다.
