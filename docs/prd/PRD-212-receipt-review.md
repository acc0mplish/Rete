# PRD-212 · 첫 수신 대조에서 확인이 필요한 설치본 모아 보기

#57 #58 #59 · 조직 관리자는 100대 중 기대 세대의 첫 수신이 확인되지 않은 설치본만 한 번에 추려 사유를 확인한다. 현재 연결·등록 실패·30분 내 배포 성공을 추론하지 않는다. 기존 서버 권한·요청·개인 모드·외부 배포 변경 없음.

- W1 client/src/components/management/assetReceiptReview.ts 신규 단독. export function receiptReviewReason(row:AssetReadRow):string|null. 기존 receiptKind와 compareAssetGeneration 사용. 미조회는 ‘조회 기록 없음’, 계획은 ‘설치 예정’, 퇴역은 ‘퇴역’, 활성 중 기대 세대 미입력은 ‘기대 세대 미입력’, 불일치는 ‘등록 세대 불일치’, 일치 후 waiting은 ‘첫 보고 대기’, unknown은 ‘첫 수신 근거 없음’. 활성 일치 received만 null. 보고 정지·수집 장애는 기존 수신 근거를 지우지 않는다.
- W2 같은 폴더 AssetBatchPanel.tsx 단독. reviewOnly boolean 기본 false, 지원 시에만 W3에 reviewOnly, onReviewOnly 전달. 기존 조건과 W1 비null 교집합. exceptionKey에 선택 포함. 필터 사용 시 각 표시 행 dl에 확인 사유와 W1 문자열 data-testid asset-batch-review-reason. 새 결과는 초기화, 기존 전체 요약 보존.
- W3 같은 폴더 AssetEvidenceFilters.tsx 단독. optional reviewOnly:boolean, onReviewOnly:(value:boolean)=>void 모두 있고 첫 보고 필터 지원 시만 KLIC 기존 스타일로 data-testid asset-batch-review 체크박스 ‘첫 수신 대조가 필요한 설치본만’ 표시. 다른 조건과 함께 적용됨을 안내. 필터 초기화에 false 전달. 기존 호출 호환.
- W4 같은 폴더 AssetReceiptSummary.tsx 및 client/tests/management/assetReceiptSummary.test.ts. 전체 요약에 W1 비null 건수 data-testid asset-batch-review-count ‘확인 필요 N대’ 별도 표시, 기존 분류·분모 유지. 95/100, 불일치·정지 등 검증.
- W5 client/tests/management/assetReceiptReview.test.ts W1 Vite SSR 테스트. 7가지 사유, 우선순위, 정상·정지·수집 장애와 세대 일치 첫 수신 제외.
- W6 client/tests/management/assetEvidenceView.test.ts와 integration/management/README.md. 기존 필터 SSR 테스트에 옵션 노출·비노출·선택 검증 추가. 문서에 교집합, 확인 사유, 추가 요청 없음과 판단 한계 설명.
- 메인 합성 OIDC Chrome 320px에서 100건 중 확인 필요 5건, 순서·교집합·초기화·추가 요청 없음, 이전 서버에서 숨김 검증. 실제 배포·등록·재시도는 미검증으로 유지.
