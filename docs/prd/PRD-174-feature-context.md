# PRD-174 · 제어 전용 설치본과 과거 기능 보고 구분 (#60 #61 #62)
기능 검색에서 사용 가능으로 보고된 기록과 지금 실행 가능 여부를 구분한다. controller의 core.host 해당 없음은 정상 역할이므로 호스트 설치나 운영체제 점검을 권하지 않는다. 실제 사용 권한·기능 활성화·목록 필터 및 API·빌드 판정·개인 경로 변경 없음.
- W1 client/src/components/management/featureContext.ts 신규. export function featureContext(row:DeviceRow,outage:CollectionOutage|null):string. lastReportAt null이면 '수신 기록 없음', 그 외 보고 정지·동일 사업장 수집 장애·상태 pending·delayed·long-unreported·never-reported·normal 순으로 기존 보고 근거 한계 설명. 정상도 '마지막 보고 기준' 명시. export function controllerHost(device:DeviceRecord):boolean. lastReportAt 존재, profile observed controller 및 유일한 core.host capability가 observed false, reportedStatus not-applicable, 양쪽 observedAt이 lastReportAt과 원문 일치할 때만 true. 외부 시간 계산·새 조회 없음.
- W2 같은 폴더 ManagementHome.tsx 및 FeatureFilter.tsx. FeatureReport에 실제 row와 outageForSite 결과 전달. 선택 기능과 일치한 보고에만 기존 라벨 직후 별도 rm-list-secondary data-testid feature-context로 W1 문구 표시. core.host not-applicable는 '제어 전용으로 보고됨' 표기 추가(서버는 이 상태를 controller에만 허용). lastReportAt null이면 실수로 available이 와도 기존 값 대신 미보고. 필터 안내는 기존 승인 한계 + 기능 상태 집계가 기능 상태·버전 목표·보고 상태 필터와 페이지 적용 전임을 안내. 기존 KLIC·320px·접근성 유지.
- W3 같은 폴더 device-guidance.ts 단독. 목록 core.host not-applicable는 조치 권고에서 제외, 상세 W1 controllerHost일 때만 해당 호스트 권고 건너뛰기. 기존 정지·장애·지연·버전 우선 유지. 다른 실제 기능 또는 정책 조치가 있으면 이를 표시. 불충분한 근거 기존 안내 보존.
- W4 같은 폴더 DeviceDetail.tsx 단독. W1 controllerHost이면 호스트 해당 없음의 기능 지원 조건 확인 안내를 '제어 전용 프로필에서는 호스트 기능을 제공하지 않습니다.'로 대체. 기존 상태·시각·지연·정지 안내와 미확인·정책 등 다른 사유 유지. 미확인 프로필 추정 금지.
- W5 client/tests/management/featureContext.test.ts 신규 및 device-guidance.test.ts. W1/W3 근거 경계·동일/외부 장애·역할 분기·권고 우선순위·정책 및 타 기능 유지 검증. 기존 회귀 보존.
- W6 client/tests/management/home.test.ts 및 detail.test.ts 단독. SSR W2/W4 선택 일치·수신 없음·정지·지연·장애·제어 전용 및 불일치 증거 회귀. 기존 테스트 보존.
메인 합성 OIDC·mTLS·320px 역할 전환, 정책 차단·권한 필요·미수신·보고 정지를 검증한다. 실제 설치 바이너리 검증 별도.

## 검토 반영
- W2 기존 feature-report 요소의 텍스트 계약을 유지하고 역할 및 시간 근거는 별도 feature-context에만 표시한다. 미수신일 때 역할 추론 금지. W1/W6 문구 합의는 수신 기록 없음, 보고 정지, 수집 장애, 판정 보류, 보고 지연, 장기 미보고, 마지막 보고 기준을 각 상황에 포함한다.
- W3/W5 기존 profile 누락 등 증거가 충분하지 않은 상세의 권고 회귀는 보존한다.
