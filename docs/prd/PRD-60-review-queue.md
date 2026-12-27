# PRD-60 조직 장애 확인·담당 인수 대기열 (#72 #61 #71 #64 #101)

관리자는 클라이언트 검색 범위에 가려진 사업장 진단까지 한 화면에서 보고, 미확인·인수 대기·내 담당·다른 담당을 구분한다. 기존 사업장 전체 진단을 다시 열어 확인·담당 인수하고 최신 목록으로 돌아간다. 현재 조건에 대한 처리 상태만 표시한다. 실제 장애 복구·종료·외부 통지·담당자 변경·접속 권한·개인 모드 변경 없음.

## 계약

- 사람 관리자 전용 GET /api/management/site-review-queue. authorizedMember(...,true), scopeRevision과 registry 관리자 권한 검증. 쿼리·본문 금지. 기존 /site-reviews/:id와 구별. registry.siteReviewQueue(member,params). 동일 읽기 트랜잭션에서 한 번 정한 서버 UTC ISO ms asOf로 현재 접근 가능한 사업장만 집계. 기존 PRD-15 diagnostic·basis 계산 공유. 활성·세대·결속, 정지 제외와 정지 이력, 장애 선언 세대, 보고 순번에 따른 기존 리뷰 무효화 유지. 진단이 없는 사업장만 제외. DB 오류를 빈 목록으로 바꾸지 않는다. 목록 읽기는 확인·인수·감사 행을 만들지 않는다.
- 정확히 {scopeRevision,asOf,items}. 사업장당 최대 1행 {siteId,cause,affected,status}. cause=collection-outage|report-delay. affected 양의 안전 정수. status=new|unclaimed|mine|other. 확인 전 new, 확인 후 미인수 unclaimed, 인수 시 현재 issuer·subject·id 해시와 저장된 owner_actor 일치하면 mine, 아니면 other. 라벨·관리자 ID·해시·revision·기기 원문을 행에 포함하지 않는다. 사이트 ID는 기존 설정의 공백 아닌 유니코드 문자열 허용, 그대로 비교한다. 상태 순서는 위 순서, 같은 상태는 수집 장애 우선, 영향 대수 내림차순, siteId JS 코드단위 오름차순. 전체 목록은 /me의 사업장 수 이내. 사업장별 전체 기기 반복 스캔 금지. 기존 쿼리에 적절한 인덱스 또는 단일 순회 사용.
- W1 integration/management/{registry.mjs,registry/reviews.mjs,server.mjs} 소유. W2 integration/management/{reviews.test.mjs,server.test.mjs} 소유. 실제 임시 SQLite로 복수 원인과 순서, 여러 관리자 인수, ID 재사용·다른 subject, 정지·재개/장애/신규 보고 시 재산정, 동일 basis 유지, 권한·범위·오류·조회 부작용 없음 검증.
- W3 client/src/components/management/contracts.ts, client/management/{inventory.ts,siteReviewQueue.ts,siteReviewQueue.test.ts} 소유. SiteReviewQueueStatus, SiteReviewQueueItem, SiteReviewQueuePage 계약. Inventory.getSiteReviewQueue?(request:{scopeRevision:ScopeRevision,signal:AbortSignal}): Promise<InventoryResult<SiteReviewQueuePage>>. OrganizationViewProps.siteReviewQueue?: ReactNode. get(...,signal,scopeRevision,true) 및 checkRevision. 엄격한 순서·키·ID 중복·시각·개수·합계 안전 검증. 취소 후 인증 실패 세션별 전달.
- W4 client/src/components/management/{ManagementShell.tsx,OrganizationView.tsx,SiteReviewQueue.tsx,siteReviewQueue.css}, client/tests/management/siteReviewQueue.test.ts 소유. ServiceAuditSummary와 같은 관리자·세션 준비·preview 가드, getSiteReviewQueue·getSiteReview·reviewSite 지원 시에만. 명시적 열기와 새로고침, asOf·상태별 사업장 수·영향 기기 합계, 상태 및 원인 AND 필터, 최초 10개와 더보기, 0건과 실패 복구. 현재 session.scope.sites와 모든 행을 대조해 미허용 ID는 결과 전체 거부, 동명은 ID 병기. KLIC 계층 390px.
- W4 목록에서 한 사업장 선택 시 목록·수치를 제거하고 기존 SiteReviewPanel로 상세 GET 후 기존 쓰기만 제공. 닫고 목록 복귀 시 반드시 새 목록 GET. 오래된 결과 재노출 금지. 목록의 필터 조건 유지, 더보기 초기화. 취소·세션 변경 격리와 기존 onSelectionAccessError. 자동 POST·재전송 금지. 테스트 ID review-queue-toggle, review-queue-refresh, review-queue-status, review-queue-cause, review-queue-row(data-site-id), review-queue-more, review-queue-open, review-queue-back. 기본 필터 값 all. SSR와 범위 검증 테스트.
- 메인 검증은 합성 OIDC mTLS 390px Chrome 미확인→확인→인수→보고 재산정, GET과 POST 수, 조회자 차단 및 10+1·필터, 관리 테스트·타입 및 독립 SHA 검토 2건.

## 독립 검토 반영

- **L7–8 개인정보·범위** — 관리자 `allowed`는 현재 전체 사업장(`registry.mjs:266`). `/me`와 동일 범위로 명시. 응답 원문에서 허용 키 외 필드 부재, 서비스 인증 거부, 이전 `scopeRevision` 거부 검증 추가.
- **L7–9 성능** — `assignment.site` 인덱스 없음. `assignment(site, id)` 인덱스와 `EXPLAIN QUERY PLAN` 증거 또는 단일 순회 증거 필수. `authorizedMember()`의 `registry.me()` 전체 기기 조회도 측정 범위에 포함.
- **L7·13 재산정 증거** — `registry/reviews.mjs`에서 수집 장애 basis는 보고 순번 제외. 보고 지연 시 신규 보고로 초기화되는 사례와 수집 장애 중 상태가 동일하면 담당이 유지되는 사례를 분리 검증.
- **L11–12 동명 사업장** — 기존 `SiteReviewPanel` 제목은 라벨만 표시. 목록 제거 후에도 상세 제목에 동명 사업장 ID 병기. 확인·인수 대상 혼동 방지.
- **L12–13 세션 격리 증거** — 지연된 이전 세션의 성공·401·403 응답, 새로고침 실패, 상세 복귀 중 범위 변경을 비동기 회귀 검증에 추가. 이전 목록·합계 재노출 및 새 세션 오차단 0건 명시.
- **W1·W2 — basis 무효화 조건 명확화.** `registry/reviews.mjs`에서 `collection-outage`는 보고 순번을 basis에 포함하지 않음. 동일 상태 신규 보고 시 인수 유지, `report-delay`는 순번 변경 시 초기화로 구분 검증.
- **W3·W4 — 개수 검증 책임 분리.** `getSiteReviewQueue` 요청에는 사업장 목록 없음. W3는 구조·중복·안전 정수 검증, W4는 `session.scope.sites` 기준 개수·소속 검증 담당.
- **W3·W4 — 오류 계약 확정.** 정상 형식의 revision 불일치는 `403`, 잘못된 응답은 `503 unavailable`. 미허용 사업장 발견 시 전체 결과 폐기 및 `onSelectionAccessError` 전달 명시.
- **W4 — 저장 중 복귀 경합 방지.** `useSiteReview`는 unmount 시 요청 취소. POST가 서버에서 완료되기 전 복귀 GET이 실행될 수 있음. 저장 중 복귀 제한과 지연 POST 회귀 검증 추가.
- **W4 — 상세 동명 구분 유지.** 기존 `SiteReviewPanel` 제목은 `site.label`만 표시. 동명 사업장 선택 시 ID 병기한 `Option` 전달.
- **검증 — 비동기 실패 시나리오 추가.** 상세 `404`, 쓰기 `409`·응답 유실 후 GET 복구, 취소 후 동일 세션 `401/403` 전달·이전 세션 무시, 새로고침 실패 시 이전 목록·합계 제거 검증. SSR만으로 확인 불가.
- W4 저장 중 복귀와 전체 접기를 막기 위해 기존 useSiteReview와 SiteReviewContent를 직접 조합해도 된다. SiteReviewPanel.tsx와 useSiteReview.ts는 수정하지 않는다. 목록에서 상세 진입·복귀 키보드 포커스 보존. W1 인덱스를 선택하면 명시적으로 assignment(site,id) 사용을 유도하고 W2가 실제 실행 계획 검증. 메인은 합성 Chrome 10+1과 저장 경합을 검증한다.
