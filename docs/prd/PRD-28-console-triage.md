# PRD-28 · 조직 콘솔에서 확인이 필요한 기기 찾기

#61·#62·#65·#70·#72. 기존 조회 결과에서 운영자가 차이·누락·지연을 좁혀 보고 최근 변경을 파악한다. 현재 조직 콘솔 안에서만 제공하며 서버 응답, 로그인, 개인 모드, 선택 대상·일괄 변경, 정책 저장, 배포는 바꾸지 않는다. 모든 숫자는 서버가 돌려준 범위나 선택 시점 기준이다. 새 조회나 권한 추정은 없다.

## 병렬 소유권

GH-100. 아래 소스는 client/src/components/management/ 기준, 테스트는 client/tests/management/ 내 지정 파일만. 기존 KLIC 토큰·컴포넌트 유지, 390px 줄바꿈, 키보드와 한국어 접근 가능한 명칭, 실제 0건 안내. ID로 대응하고 사용자 입력을 HTML로 삽입하지 않는다. 각자 동작 테스트를 추가한다.

- W1 PolicyPreviewResults.tsx, policyPreviewResults.css, policyPreviewResults.test.ts. 초안 대비 전체·차이·일치·미확인·규칙 충돌 select(data-testid policy-result-filter, value all/different/same/unknown/conflict). 전체 요약 유지, 필터 결과 대수와 행만 변경. 관측 없으면 미확인, 충돌은 독립. 원래 행과 결과 쌍을 유지하고 새 preview 객체로 변경 시 전체로 초기화. 기존 불일치 거부 유지.
- W2 SiteDiagnostics.tsx, 새 diagnosticFilter.css, 새 diagnosticFilter.test.ts. 원인별 사업장·기기 합계를 전체 진단 대상으로 제공하고 전체·수집 장애·보고 지연 select(data-testid diagnostic-filter, value all/collection-outage/report-delay)로 표시 목록만 좁힌다. 서버의 실제 원인 enum에 매핑한다. 원인 전환 시 기존 검토 패널을 닫고 첫 5곳부터, 더 보기 포커스·동명 사업장 구분 유지. 재조회 시 표시 범위에 없는 사업장 패널이 임의로 다시 열리지 않도록 한다. 확인/담당자 변경 요청 생성 금지.
- W3 DeviceDetail.tsx, detail.css, 새 reportTransitions.test.ts. 현재 결속의 최근 수락 보고 최대 20건에서 인접한 유효 순번·수신 시각 쌍의 OS 또는 버전 문자열 변경을 시간순 방향(이전 → 이후)으로 요약한다. data-testid report-transitions. 비교 가능 쌍 수, 변경 쌍 수, 가장 최근 변경 전후 OS·버전 및 새 보고의 서버 수신 시각. 2건 미만·비교 불가와 변경 없음 구분. 설치 성공·업데이트·원인·복구를 단정하지 않는다. 기존 펼침/간격 유지.
- W4 SelectedVersions.tsx, selectedVersions.css, selectedVersions.test.ts. 기존 OS 집계 아래에 목표 미달 기기만 신원 확인 가능한 ID·사업장·보고 버전·목표·보고 정지 여부로 표시한다(data-testid below-target-device). 선택 순서 유지, 5대씩 더 보기, 선택 변경 시 표시 한도 초기화, 동명 사업장 구분. 0대 명시. 선택 당시 값임을 유지하고 목록 조회·선택 변경·배포 동작 금지. 기존 미설정·권한·미선택 숨김 보존.

## 검수

집계와 목록의 일치, 0건·전환·누락·장문과 접근성, 모듈 테스트, 타입 검사, 합성 OIDC+mTLS 개발 환경에서 Chrome 좁은 화면 검증. 제외된 기기나 다른 조직 정보를 결합하지 않는다. 기존 자동화가 의존하는 테스트 ID와 초기 목록 유지.

## 독립 검토 반영

W1 기존 select 금지 테스트는 지정 필터 하나만 허용하고 편집 컨트롤 금지 유지. W2 전체 진단 0건은 기존 상위 숨김 유지, 원인 필터 후 0건일 때만 안내한다. W4 reportSuspended 누락은 미확인으로 표시하고 테스트한다. 모든 작업은 기존 응답에서만 계산한다.
