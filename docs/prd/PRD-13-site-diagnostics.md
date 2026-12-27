# PRD-13 · 사업장별 수집 장애와 보고 지연 진단

[#72](https://github.com/acc0mplish/Rete/issues/72) · [#61](https://github.com/acc0mplish/Rete/issues/61) · [수집 장애](PRD-7-collection.md) · [최근 보고](PRD-11-report-history.md)

## 운영 목표

조직 담당자가 개인 세션이나 원격 화면을 열지 않고 담당 사업장의 공통 수집 장애와 일부 설치본의 보고 지연을 구분한다. 관리 서비스의 읽기 전용 진단 범위다. 수집 장애는 운영자가 선언한 상태만 사용한다. 지연만으로 중계 장애, 정책 실패, 실제 오프라인 또는 복구를 단정하지 않는다. 외부 통지·확인자 기록·담당 배정·경보 종료·실제 장치 작업은 후속 과제로 남긴다.

## 범위와 API

- 기존 GET /api/management/clients의 선택 응답 필드 siteDiagnostics를 사용한다. 추가 네트워크 요청이나 별도 장치 목록을 만들지 않는다. 서버는 현재 권한과 사업장·그룹·검색·OS·버전 조건을 적용한 뒤 보고 상태 필터와 페이지 분할 전에 진단을 집계한다. 기준 시각은 기존 asOf다. 설치 예정은 제외한다. 커서 조회에서는 기존 검증과 동일한 집합에서 계산한다.
- 응답 형식은 {site: {id,label}, registered, delayed, longUnreported, neverReported, affected, cause, lastConfirmedAt} 배열이다. 동일 ID 사업장은 한 번만 등장한다. 조회 대상 중 등록 설치본이 없거나 특이 사항이 없는 사업장은 제외한다. 같은 이름을 가진 사업장은 ID를 함께 표시한다.
- collection-outage는 수집 장애 사업장이다. affected는 해당 조건의 등록 수다. 세 가지 개별 미보고 수치는 null이다. 마지막 확인 시각은 기존 선언값 또는 null이다. 이 사업장은 보고 지연에 중복 집계하지 않는다. 수집 장애가 해제되면 실제 최근 수신 시각으로 집계한다. 기존 목록 상단 장애 경고는 검색 결과가 0대여도 유지한다.
- report-delay는 수집 장애가 없고 보고 지연·장기 미보고·최초 미보고 중 하나 이상인 사업장이다. affected는 세 정수의 합이다. lastConfirmedAt은 null이다. 하나의 기기는 한 분류에만 들어간다. 판정은 기존 deviceRow의 결과를 그대로 사용한다. 사업장별 이름이나 수량은 권한 밖으로 전달하지 않는다.
- 정렬은 수집 장애 우선, 영향 수 내림차순, 마지막으로 사업장 ID 오름차순이다. 표시와 집계는 등록 세대가 유효한 기기만 포함한다. 기존 응답과 호환되도록 클라이언트는 필드 누락을 지원한다.

## 화면과 인수

KLIC 목록에서 '사업장 진단' 접이식 영역에 영향 사업장 수·영향 기기 수를 표시한다. 펼치면 원인, 사업장, 영향 수, 최근 확인 또는 다음 확인 방법을 읽을 수 있다. 수집 장애와 개별 지연에 서로 다른 안내를 제공한다. 최대 5개씩 추가 표시한다. 조건 변경 및 권한 변경으로 사라진 결과는 즉시 제거한다. 조회 실패·갱신 시 이전 집계를 새 조건의 결과로 보여 주지 않는다. 키보드 조작과 390px 레이아웃을 확인한다.

- W1 GH-101은 integration/management/registry/page.mjs와 registry/site-diagnostics.mjs만 맡는다. W2는 integration/management/site-diagnostics.test.mjs에서 20대의 단일 장애, 미보고 중복 배제, 이름 중복, 권한, 커서와 모든 필터, 180초·900초 경계와 복구를 확인한다.
- W3 GH-100은 client/src/components/management/의 계약·목록·진단 컴포넌트·CSS 및 client/tests/management/ 렌더 테스트를 맡는다. data-testid는 site-diagnostics, toggle-diagnostics, diagnostic-site, more-diagnostics다.
- W4 GH-101은 integration/management/tests/acceptance/diagnostics.py에서 시험 환경을 구성하고 실제 HTTPS·OIDC 조회, 관리자와 조회자 범위 차이, 모바일 및 키보드 조작을 검증한다. 관리자 세션의 응답을 다른 계정에서 재사용하지 않는다.

## 검토 반영

- 집계 입력은 page.mjs의 versionMatching이며 기존 collection 경고는 유지한다. 진단 영역에 ‘보고 상태 필터 제외’ 기준을 명시한다. 검색 0건은 진단 0건이며 기존 장애 경고만 유지된다. 별도 진단이 없거나 필드가 없으면 영역을 숨긴다.
- 목록은 ready이며 refreshing이 아닐 때만 진단을 표시한다. 갱신 실패·401·403·권한 축소·지연된 이전 응답에서 기존 진단이 사라지는지 검증한다. 조건 변경 시 접힘 상태로 초기화하고 다시 펼치면 첫 5대상만 보여 준다.
- W4는 영향 사업장을 6개 이상 구성한다. 첫 5개, 추가 표시, 조건 변경, 필드 누락, 갱신 실패 후 재시도, 커서 만료 후 첫 페이지 복귀를 실제 기동 시험에 포함한다. W3는 권한 및 로딩·실패·비호환 상태의 렌더 테스트를 포함한다.
