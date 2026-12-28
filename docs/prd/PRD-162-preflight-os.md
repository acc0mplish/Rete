# PRD-162 · 그룹 설치 점검의 보고 OS 조건 (#101, #66~69)

현재 Windows·macOS·Linux 사유는 지적이 있는 기기만 뜻한다. 운영자가 특정 OS의 설치 공간·권한·미확인·지적 없음까지 확인하려면 별도 조건이 필요하다. 격리된 조직 관리자의 기존 그룹 점검 API를 확장한다. 보고 수집, 권한, 설치 실행, 개인 모드는 변경하지 않는다.

- GET /group-preflight에서 os 선택 시 windows, macos, linux, unknown 중 하나만 허용. 중복·빈값·그 외 값은 400. 미지정 기존 응답 구조 유지. 지정 시 동일 os 필드만 추가. 기존 사업장·그룹 권한 및 그룹 존재 검사를 우선한다. 정확한 기기 ID와 projectPreflight의 os로 범위를 좁힌 뒤 total과 사유별 counts를 집계하고 마지막에 reason 필터·ID 정렬·20개 제한. 유효 그룹에서 OS 일치 0대는 200. unknown은 운영체제 미보고로 진단 미확인 사유와 구분한다.
- 클라이언트 GroupPreflightQuery에 os?: DeviceOs. 어댑터는 요청·응답 필드 일치, 모든 행 OS, 다른 OS 전용 사유 수 0, unknown에서는 evidence===total 확인. 20행 밖이나 reason으로 가려진 모순도 거부. 기존 동시 사유 검증 유지.
- 운영체제 선택 data-testid group-preflight-os, 전체 기본값 빈 문자열이면 생략. 보고된 마지막 OS 기준이며 정지·수집 장애·오래된 보고를 최신 상태나 설치 가능으로 해석하지 않는다. 조건 편집 시 기존 결과 즉시 제거하고 명시적 조회만 수행. 조회 결과에 적용 OS와 집계 범위를 명시. 설치본 다시 조회는 동일 사업장·그룹과 ID를 유지하고 OS와 사유를 함께 해제해 이후 변경된 OS가 보이도록 안내한다. 기존 경쟁·접근 오류 처리 유지. KLIC 320px.
- W1 integration/management/registry/group-preflight.mjs 서버 단독.
- W2 client/management/groupPreflight.ts 쿼리와 엄격한 응답 검증.
- W3 client/src/components/management/GroupPreflight.tsx UI·readGroupPreflight의 os 요청 응답 일치 검증.
- W4 integration/management/group-preflight.test.mjs 서버 회귀. 20대 밖 포함, 미보고·장애·정지, 기기·사유·그룹·권한 및 무효 요청.
- W5 client/management/groupPreflight.test.ts 어댑터 회귀. 가려진 수·응답 모순·기존 호출 검증.
- W6 client/tests/management/groupPreflight.test.ts Vite SSR 및 read OS 대조·오류 검증. 기존 검사 보존.
- D1 client/src/components/management/contracts.ts GroupPreflightQuery만 변경. D2 integration/management/README.md 사용 예시.
- 메인이 실제 로컬 OIDC mTLS의 Windows·macOS·Linux 합성 보고, 320px 교체 조회, 타입·회귀·독립 검토 2건과 통합 후 재검증 수행. 실제 OS 권한 승인·설치 검증은 별도.
