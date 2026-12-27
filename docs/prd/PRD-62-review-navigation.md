# PRD-62 장애 대기열에서 사업장 기기 찾기 (#61 #63 #71 #72 #101)

관리자가 전체 장애 대기열에서 이름·ID로 사업장을 찾고 같은 사업장의 기기 목록으로 이동한다. 동명 사업장은 ID로 식별한다. 영향 기기 수와 이동할 사업장 전체 등록 대수가 다를 수 있음을 밝힌다. 기존 진단 열기와 담당 인수는 그대로 둔다. 권한·개인 모드·서버 계약 변경, 임의 기기 선택, 원격 실행·통지 없음.

- W1 client/src/components/management/reviewQueueFilter.ts 및 client/tests/management/reviewQueueFilter.test.ts. export interface QueueFilters {status:SiteReviewQueueStatus|"all";cause:SiteReviewQueueItem["cause"]|"all";query?:string}. export function filterQueue(items:readonly SiteReviewQueueItem[],sites:ReadonlyMap<string,Option>,filters:QueueFilters):readonly SiteReviewQueueItem[]. 현재 허용 사업장만, 상태·원인 AND (사업장 표시 이름 또는 ID 부분 문자열, NFC·대소문자 무시·양끝 공백 제거). 허용된 모든 조회 행에 적용하고 정렬·원본 보존. 빈 검색, 동명, 한글 조합, 11번째, 특수문자, 미허용 ID 검증. 기존 loadSiteReviewQueue의 미허용 응답 전체 거부 유지.
- W2 client/src/components/management/{SiteReviewQueue.tsx,ManagementShell.tsx,siteReviewQueue.css}. 기존 QueueProps, SiteReviewQueueResults에 optional onBrowseClients?: OrganizationViewProps["onBrowseClients"] 추가. 기존 셸의 onBrowseClients 전달. 목록 행에 data-testid=review-queue-browse 버튼, 사용자에게 사업장 전체 기기임을 명시하고 accessible name에 표시 이름 포함. session.permissions.clients와 live 권한, 지원 콜백 필요. 동작은 onBrowseClients(siteId,null)만 호출하고 기존 셸 검증 유지. 상세·저장·로딩·오류 중 이동 없음. 확인·인수 자동 실행 금지.
- W2 검색 인풋 review-queue-search, 필터 전체 초기화 review-queue-reset, 필터 일치 사업장 수·영향 기기 소계 review-queue-matches 표시. 기존 총계는 전체 기준 명시. 10개 제한 전 filterQueue, 더보기·필터 변경·복귀 및 접기 초기화 유지. 상세 복귀 시 검색 유지, 조건 초기화는 전체 상태·원인과 검색만 초기화, 서버 요청 금지. KLIC 계층·390px. 기존 review-queue-open 유지.
- W3 client/tests/management/siteReviewNavigation.test.ts. 실제 SiteReviewQueueResults SSR로 옵션 콜백 유무, 동명 ID·접근성, 10개 제한과 11번째 검색, 조건별 소계·빈 결과, 입력 이스케이프 검증. 기존 테스트 유지.
- 별도 M2-11 W4 docs/prd/M2-gate-report.md만 담당. 메인이 전달하는 기준 SHA의 전체 하네스·원격 CI·외부 차단 근거만 보충한다. 완료 선언과 단계 변경 금지. PRD-62와 독립 통합.
- 메인이 합성 OIDC·mTLS Chrome 390px와 관리 테스트·타입 검사·최종 SHA 검토로 확인한다.

## 사전 검토 반영

- **W2 권한** — `live 권한`을 `!previewControls && session.kind === "ready" && !session.refreshing`으로 명시. `ManagementSession.permissions`에는 `organization`, `clients`만 존재.
- **W2 stale 이동** — 클릭 시 현재 세션·`scopeRevision`·사업장 소속 재검증 명시. 이전 세션 콜백, 권한 회수, 새로고침 중 이동 차단. 기존 `onBrowseClients`는 캡처한 `account`를 검사하므로 현재성 보장 별도 확인 필요.
- **W3 검증** — SSR과 별도로 Chrome에서 동명 사업장 선택 후 정확한 `siteId`, `group=null`, 무선택 상태, 권한 변경 후 이전 행 이동 차단 검증 추가.
- **W4 M2 경계** — 로컬 하네스 SHA와 원격 CI의 `head_sha`·run·attempt·결과 각각 기록. SHA 불일치·미완료 실행은 선행 참고 증거로만 분류. PRD-62 합성 검증을 M2 최종 산출물·실기기·서명 증거로 승계 금지.
- **W1 검색 계약** `reviewQueueSiteOptions()`가 동명 사업장에 `(ID)`를 붙임. 원본 이름·ID를 각각 검색하고 표시용 접미사는 검색 대상에서 제외. NFC 정규화는 비교에만 적용하고 권한 검사·이동에는 원본 ID 유지.
- **W2 권한** `live 권한`을 `!previewControls && session.kind === "ready" && !session.refreshing`으로 명시. `permissions.live` 필드 없음. 기존 `canBrowseSite()` 검증 유지.
- **W2 KLIC** `siteReviewQueue.css`의 필드 스타일과 `:focus-visible`에 검색 `input` 추가. 명시적 `<label>`, 390px 긴 사업장명·ID 및 두 버튼 줄바꿈, 가로 넘침 없음 검증.
- **W2 호환성** 기존 `siteReviewQueue.test.ts:90–97`이 총계 `<dt>` 문구 고정. 전체 기준 안내는 `<dl>` 외부에 추가. 일치 소계는 10개 제한 전 계산.
- **W3 검증** `SiteReviewQueueResults` SSR에는 검색 입력·초기화·권한 분기 없음. Chrome 검증에 입력 이스케이프, 조건 초기화 시 요청 0건, 상세 복귀 검색·포커스, 접기 초기화, 권한 없는 버튼 숨김, 동명 11번째 사업장 이동 후 정확한 ID·그룹 미지정·진단 변경 요청 0건 명시.
- 최종 검색 기준은 원본 ID 및 실제 표시된 이름(동명 ID 접미사 포함)이다. 표시에 없는 이름을 복원하지 않는다. NFC는 검색 전용. W2·W3는 SiteReviewQueueResults의 filters.query?:string, onBrowseClients? 계약을 유지한다. W2 기존 셸의 이동 콜백은 세션별 유효성·갱신·권한 검사를 보강한다.
