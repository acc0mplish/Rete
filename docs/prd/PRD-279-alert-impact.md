# PRD-279 미확인 사업장 변경 알림의 영향 범위 (#72 #59)
운영자가 변경 알림 전체의 현재 영향 대수를 보고 보고 지연과 수집 장애를 구분해 해당 사업장 진단을 연다. 전체 대기열과 비교 기준은 바꾸지 않는다. 중계 동일성·개별 기기 복구·외부 통지를 추정하지 않는다. 웹 관리 전용, 기존 접근 범위와 개인 모드 보존.
- W1 client/src/components/management/queueChanges.ts만. export function alertImpact(alerts: readonly QueueAlert[], sites: ReadonlyMap<string, Option>) 반환 {rows, totals}. 허용 사이트만 포함하고 같은 siteId 중 최초 한 건만 원래 순서로 채택. rows는 {alert,site}[]이고 totals는 all, "report-delay", "collection-outage" 각각 {count,affected} 현재 원인과 현재 대수 합. 렌더 제한 전 계산. 기존 queueChanges API 유지.
- W2 같은 폴더 QueueAlerts.tsx만. W1 사용. 현재 변경 알림만 대상으로 전체·보고 지연·수집 장애 세 필터 버튼(data-testid queue-alert-filter-all, queue-alert-filter-report-delay, queue-alert-filter-collection-outage, aria-pressed, org-button, 부모 class queue-alerts__filters). 각 버튼에 원인명, N곳, N대 표시. '변경 알림 기준'과 '같은 중계 장애나 기기 복구를 뜻하지 않습니다' 명시. 항상 필터 표시, 빈 선택은 안내와 다른 필터 전환 허용. 선택 변경 및 비교 기준 갱신 시 10행 초기화, 기준 갱신 시 전체 선택, 더 보기·진단 유지. 신규/변경 상태는 필터 무관 전체. 권한 밖 행 노출 금지.
- W3 client/tests/management/queueChanges.test.ts만. 실제 SSR에서 초기 10건 밖을 포함한 합계, 중복·미허용 제외, 현재 원인 변경·동일 대수, 빈 상태와 버튼 접근성, 이전 API 유지. 원본 SSR assertion 실패 필요. 신규 함수 직접 import 금지.
- W4 client/src/components/management/queueAlerts.css만. KLIC 기존 토큰으로 필터 행 줄바꿈·선택·초점, 320px 유지. 타 화면 변경 금지.
- W5 client/tests/management/alertImpact.test.ts 신규만. W1 직접 단위 검사. 반복 갱신 중복 없음, 허용 목록과 최초 행, 20대 영향, 원인 전환 및 빈 상태. 소스 불변 확인.
- W6 integration/management/README.md만. 비교 기준과 전체 대기열 차이, 집계와 선택 방법 및 제한 기록.
단계 A W3만 먼저 수정. 원본 assertion 확인 후 나머지 작업. 메인 합성 OIDC mTLS 320px에서 필터 선택과 동일 갱신·원인 전환 검증. 독립 검토 후 통합.

## 독립 검토 반영
W2·W3 버튼 testid는 queue-alert-filter-all, queue-alert-filter-delay, queue-alert-filter-outage로 최종 지정한다. 기존 원시값 노출 금지 테스트를 유지한다. W2는 SiteReviewQueue.tsx도 단독 소유한다. 동일 관찰 중 page가 갱신 중 비더라도 선택·더 보기 상태를 부모에서 유지하고 관찰 전환 및 기준 갱신 때 초기화한다. 이전 데이터는 갱신 중 렌더하지 않는다. 기존 SSR 호출 호환을 위해 선택 상태 props는 선택으로 한다. W3은 SSR에서 제어 상태를 지정하지 않아도 된다.
