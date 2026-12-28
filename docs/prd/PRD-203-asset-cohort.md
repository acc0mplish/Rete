# PRD-203 · 최대 100대 등록 세대와 첫 수신 대조

#57 #58 #59 · 조직 관리자 설치본 대조에서 최대 100개 ID를 한 번에 입력한다. 기존 서버 20개 상한과 감사·권한을 유지한다. 20개씩 최대 5번 순차 요청하고 전부 검증된 경우에만 표시한다. 요청별 시각이 다르며 단일 스냅샷이나 30분 배포 성공률이 아니다. 기기 등록 요청·개인 모드·외부 배포 변경 없음.

- W1 client/src/components/management/assetBatchInput.ts와 client/tests/management/assetBatchInput.test.ts. 기존 parseAssetBatch의 입력 상한만 100개로 확장. 20·21·100·101, 묶음 경계 중복, 빈 줄 포함 실제 행 번호 검증.
- W2 같은 컴포넌트 폴더 assetBatchRead.ts. export type AssetReadRow={id:string;expected:number|null;record:AssetRecord|null;asOf:string}. export async function readAssetBatches(inventory:Pick<Inventory,"getAssetBatch">,session:ManagementSession,rows:readonly {id:string;expected:number|null}[],signal:AbortSignal):Promise<InventoryResult<readonly AssetReadRow[]>>. 1~100개 고유 ID로 제한. 순차 20개씩, 기존 플래그 true만 includeFirstReceipt:true. 매회 scopeRevision 불일치 403 forbidden, 요청 오류는 원문 전달(취소 이후 401/403 포함), 누락·예외·순서·수량·사업장 불일치·취소는 503 unavailable. 중간 실패·취소 후 후속 요청 금지. 항목별 서버 asOf와 입력 expected 보존.
- W3 AssetBatchPanel.tsx 단독. W2 사용. 기존 늦은 권한 오류 처리·입력 변경·세션 교체·접기 취소 유지. 입력 안내 최대 100개, 묶음당 20개. 20개 이하면 기존 조회 시각, 초과 시 단일 시각 대신 묶음별 시각 차이 안내와 행별 UTC time 추가. 행별 asOf를 모든 필터와 AssetEvidence에 적용. 지원 플래그 true만 요약 아래 W4 <AssetReceiptSummary rows={rows} />. 필터 변경에도 전체 분모 유지. 기존 KLIC.
- W4 AssetReceiptSummary.tsx 단독. export function AssetReceiptSummary({rows}:{rows:readonly AssetReadRow[]}). data-testid asset-batch-receipt-summary 아래 전체 N대와 배타적 5개 수치. 활성 외, 활성 중 기대 세대 불일치 또는 미입력, 활성 세대 일치 중 첫 수신 기록·첫 보고 대기·첫 수신 근거 없음. receiptKind 사용. 첫 기록은 과거 근거로 현재 상태나 30분 내 등록 성공 판정이 아님을 명시. 기존 KLIC 스타일.
- W5 client/tests/management/assetBatchRead.test.ts. W2 순서·건수·혼합 시각·지원 플래그·중간 실패·권한·취소·중복·범위 이탈·옛 서버 검증.
- W6 client/tests/management/assetReceiptSummary.test.ts와 integration/management/README.md. W4 Vite SSR 합성 100대 중 95대 일치 수신 및 나머지 5대 분류, 정지·장애·미입력·퇴역 등 경계 확인. 문서에 API 20개와 화면 100개 경계, 중간 실패 시 앞선 조회 감사 유지, 운영 등록 시험과 차이 명시.
- 메인 Chrome 320px 합성 OIDC·mTLS와 실제 5회 조회, 중간 오류·재시도·필터 무요청 및 기존 API 검증.
