# PRD-224 · 설치본 등록부의 사업장별 보고 상태 대조

#58 #72 조직 관리자 일괄 대조에서 첫 수신 이력과 별도로 활성 등록의 최근 보고 상태를 사업장별로 좁힌다. 수집 장애와 보고 정지 기기는 개별 보고 지연으로 집계하지 않는다. 기존 요청의 각 행 기준 시각 사용. 추가 요청·저장·알림·장애 원인 및 복구 판정·개인 모드 변경 없음.

- W1 client/src/components/management/assetHealth.ts 신규. export type AssetHealth="normal"|"delayed"|"long-unreported"|"never-reported"|"suspended"|"outage"|"pending"|"inactive". export function assetHealth(row:AssetReadRow):AssetHealth. 비활성·미조회 inactive, 활성은 정지 우선, 수집 장애, 잘못된 시각 또는 미래 수신 pending, 나머지 기존 contracts.ts classifyReport collecting 사용. export function assetHealthCounts(rows:readonly AssetReadRow[],site:string):Record<AssetHealth,number>. site 빈 문자열이면 전체, 지정 시 record.siteId 완전 일치만 집계. export const healthLabels 한글 표시값 기존 REPORT_STATE_LABELS 활용.
- W2 같은 폴더 AssetHealthFilters.tsx 신규. export function AssetHealthFilters({rows,sites,site,health,onSite,onHealth}) props readonly AssetReadRow[], readonly {id:string;label:string}[], string, AssetHealth|"all", (value:string)=>void, (value:AssetHealth|"all")=>void. 기존 rm-asset-evidence KLIC. 입력에 나타나는 사업장만 label과 ID 표시, data-testid asset-batch-site 빈 값 전체. 상태 select data-testid asset-batch-health all 및 W1 8종. data-testid asset-batch-health-summary에 선택 사업장 기준 전체 상태별 수치(다른 필터 제외) 및 여러 시각·정지 우선과 복구 단정 금지 안내. 신규 요청 금지.
- W3 AssetBatchPanel.tsx와 AssetEvidenceFilters.tsx 단독. W2를 기존 필터 바로 위에 연결. site 기본 "", health 기본 all. 기존 필터와 교집합, exceptionKey 반영, 초기화 버튼에 optional onResetHealth 콜백 연결. 행별 dl에 W1 최근 보고 판정 data-testid asset-batch-health-row. 기존 첫 수신 전체 분모와 행 순서, 기존 정지·장애 경고 유지.
- W4 client/tests/management/assetHealth.test.ts 신규. W1 180·900초와 +1ms, 정지·장애 중첩, 미보고·미래, 서로 다른 묶음 시각, 동명 사업장, 20대 중 19대 정상과 1대 지연 검증.
- W5 client/tests/management/assetHealthView.test.ts 신규 Vite SSR. W2 8가지 상태와 사업장 노출·한글 및 특수문자 ID·선택·집계·렌더 시 콜백 없음 확인.
- W6 integration/management/README.md 단독. 기준 시각·분류 순서와 180초·900초 경계, 기존 첫 수신 요약·회복 판정과 차이 설명.
- 메인 합성 OIDC Chrome 320px 100건, 사업장·상태·세대·첫 수신 교집합과 초기화·무요청 확인. 실제 중계 장애 병합 및 통지 전달은 별도.
