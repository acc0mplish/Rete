# PRD-58 등록 대기열에서 수집 장애 사업장 구분 (#57 #58 #59 #61 #72 #101)

조직 관리자가 설치 예정·첫 보고 대기·보고 정지 중 사업장 수집 장애의 영향을 받을 수 있는 대상만 찾고, 현재 페이지 밖의 규모도 확인한다. 수집 장애 지정이 없다는 사실은 정상 작동을 보증하지 않는다. 설치 예정은 활성 등록 대수에 포함하지 않는다. 기존 등록·사전 승인·개인 모드·자격 발급 흐름 변경 없음.

## 조회와 집계

- 기존 관리자 GET /api/management/onboarding의 선택 쿼리 collection=all|outage|unflagged 추가. 미지정 호출은 기존 4필드 응답 유지. 중복·빈값·알 수 없는 값은 400, retired에는 금지. 기존 인증·범위·본문 제한 유지. 조직 콘솔은 기본과 초기화 모두 명시적으로 all을 보낸다.
- 명시한 경우에만 응답에 counts 추가. counts = {planned:{outage,unflagged},awaiting:{outage,unflagged},suspended:{outage,unflagged}}. 각 수는 scope·q·site 적용 후 stage·collection 필터와 페이지 적용 전 전체 기준이며 0 포함. 실제 total 및 items는 stage와 collection을 모두 적용한 뒤 기존 정렬·20건·커서 사용. 기존 collectionOutage와 동일 기준. 유효성은 현재 결속/세대와 선택한 조건을 유지한다. 커서 결속에 collection과 counts 반영, 명시 all과 생략 교환 불가. 기존 5분 최초 발급 수명 유지. 다른 필터로 가려진 단계의 집계가 바뀌어도 다음 페이지 요청은 400 cursor-expired.
- W1 integration/management/registry/onboarding.mjs, integration/management/server.mjs 단독 소유. W2 integration/management/{onboarding.test.mjs,server.test.mjs,tests/acceptance/onboarding.py} 단독 소유. 실제 registry 및 HTTPS로 6구간, 20+1, 필터 밖 변경·커서 재사용, 권한·retired 확인. 기존 acceptance 관리 화면 쿼리에 collection=all 추가 및 counts 정확히 대조. 기존 요청별 검증·legacy API 테스트 유지.
- W3 client/src/components/management/contracts.ts, client/management/{inventory.ts,onboarding.ts,onboarding.test.ts}. export type OnboardingCollection = "all" | "outage" | "unflagged". OnboardingQuery.collection?: OnboardingCollection, OnboardingPage.counts?: OnboardingCounts. 엄격한 키·안전 정수·합계·행별 구간 최소 수·collection과 stage 일치·legacy 분리 확인. 쿼리 복제, get(...,signal,scopeRevision,true)로 취소된 인증 실패 전달. 기존 어댑터 호출 URL 호환.
- W4 client/src/components/management/{OnboardingQueue.tsx,useOnboardingQueue.ts,onboarding.css}, client/tests/management/onboarding.test.ts 소유. 새 선택 data-testid=onboarding-collection, 집계 data-testid=onboarding-counts. 3단계 × 장애 지정/미지정 대수, 검색어·사업장 기준과 단계·장애 조건 적용 전임을 명시. 적용 전·로딩 중에는 이전 집계·결과 숨김. 필터 변경·페이지·초기화 시 선택과 승인 패널 정리. KLIC 계층, 390px. 기존 canReviewEnrollment·권한·세션 동작 유지. 집계 출력 및 조건 검증 테스트.
- 메인 기존 acceptance 합성 HTTPS Chrome, 별도 장애 사업장·필터 조합·0건·20+1·첫 보고 시 커서 만료, 관리 테스트와 타입 검사 및 최종 SHA 독립 검토 2건.

## 독립 검토 반영

- **W1 범위** — `registry.mjs:241,302–303`의 기존 `readUnreported(allowed)` 재사용 명시. `received_at IS NULL`인 현재 결속만 집계. 첫 보고 이후 정지된 기기는 제외. 미등록 `site`는 6구간 모두 0.
- **W1 호환성** — `collection` 생략 시 기존 커서 결속과 `stage=planned` 조회 최적화 유지. 명시 시에만 단계와 무관하게 전체 후보를 같은 트랜잭션에서 한 번 읽어 집계·목록 생성.
- **W2 스냅샷** — 선택 결과의 `binding`·`controlRevision` 변경은 집계가 같아도 만료. `q`·`site` 밖 변경은 커서 유지. 두 경우 회귀 검증 추가.
- **W2·W4 페이지** — 41건 `20+20+1` 검증 추가. 페이지별 동일 집계, 중복·누락 없음, 이전 페이지 복귀, 최초 발급 기준 5분 만료 확인. 기존 21건만으로 중간 페이지 재발급 검증 불가.
- **W3 · 10행** — `collection` 명시 시 `counts` 필수, 생략 시 금지. 6구간 전체 합의 안전 정수 여부와 선택 구간 합계 `=== total` 검증. 요청 후 원본 쿼리 변경, 취소 후 401·403 전달 회귀 테스트 추가.
- **W4 · 11행** — 기존 `수집 장애 있음/없음`을 `장애 지정/미지정`으로 변경. 미지정은 정상 보증이 아님을 표시. 결과 0건에도 필터 적용 전 집계 유지.
- **W2 · 9행** — `acceptance/onboarding.py`의 `expected_item()`은 `collectionOutage: False` 고정. 장애 여부를 선택 인자로 추가하고 기본값 유지. 공유 호출자 `report_readiness.py`의 기존 계약 보존.
- **인수 검증 · 12행** — 현재 설치 예정 19대라 `stage=planned`에서 다음 페이지 없음. 설치 예정 21대 이상 구성 후 해당 필터에서 첫 보고 발생, 다음 페이지 `400 cursor-expired`, 첫 페이지 복귀 시 조건 유지·집계 갱신까지 검증. 현재 acceptance는 첫 보고 전에 대기열을 닫아 커서 만료를 검증하지 못함.
- W2 기존 acceptance 19+2 준비는 유지. 추가 41대와 첫 보고로 인한 커서 만료 Chrome 검증은 메인이 별도 합성 fixture에서 실행. W2는 서버 테스트에서 41건과 변경 검증. W4 UI 기본과 초기화는 collection=all, stage 전체는 기존대로 빈 문자열. W1 GET onboarding 본문이 있으면 인증 후 거절한다.
