# PRD-23 · 관리 보고 정지 필터와 장애 진단 분리

#61·#71·#72. 관리자가 의도적으로 수신을 정지한 설치본을 따로 찾는다. 기존 시간 기반 상태 판정과 등록 수는 유지하며, 보고를 받을 수 없는 기기를 개별 지연 경보나 수집 장애 영향 기기로 계산하지 않는다. 개인·미리보기·원격 세션 변경 없음.

- GET clients 선택 쿼리 reportMode는 accepting 또는 suspended만 허용한다. 미지정은 전체다. 기존 권한·사업장·그룹·OS·검색어 적용 뒤 reportModeCounts:{accepting,suspended}를 계산해 항상 반환한다. 이어 reportMode 적용, 기능 집계 및 조건, 버전 집계 및 조건, 진단·보고 상태 집계, 상태 조건, 페이지 순이다. 필터 선택 시 예정 자산은 0이다. 정지 여부는 reportSuspended:true로만 표시하며 수락 중일 때는 키가 없다. 지원 신호는 reportModeCounts 존재다. 커서는 reportMode와 필터 전 범위의 정지 여부에 결속한다.
- W1 GH-101 integration/management/registry/page.mjs, server/http.mjs, server.test.mjs, report-mode.test.mjs. 쿼리·집계·필터·페이지와 커서 변경, 빈 값·중복·오타 400 invalid-query, 조회자 격리·다른 조건 조합·스냅샷 무효화 검사. 진단 자체는 W2 담당.
- W2 GH-101 integration/management/registry/{site-diagnostics.mjs,reviews.mjs}, site-diagnostics.test.mjs, reviews.test.mjs. collectSiteDiagnostics와 전체 사업장 검토 모두 정지 기기를 registered 및 affected에서 제외한다. 수집 장애의 전역 안내 collection은 그대로다. 진단 대상이 없으면 기존처럼 항목 없음·검토 404. 정지·재개로 영향 집합이 바뀌면 이미 받은 revision으로 기록할 수 없고, 같은 기기·상태로 돌아와도 이전 확인과 담당이 부활하지 않아야 한다. 기존 정지 이력 없는 사업장의 저장된 검토는 보존한다. 조회·저장·재시작·정지·재개 및 수집 장애 회귀 검사.
- W3 GH-100 client/src/components/management/{contracts.ts,ManagementHome.tsx,SiteDiagnostics.tsx,ManagementShell.tsx,querySelection.ts,useFleetSelection.ts,list.css}와 client/tests/management/{home.test.ts,querySelection.test.ts}. ReportMode 타입, ClientFilters.reportMode?:ReportMode|null 및 ClientPage.reportModeCounts? 계약. null 생략. KLIC 관리 보고 select data-testid="report-mode-filter"에 전체·수락 중·정지와 대수 표시. 지원 서버에서만 표시하고 선택 변경 시 기존 선택과 커서를 지운다. 보고 상태와 실제 수신 정지를 구분하고 진단은 정지 기기 제외임을 명시한다. 모드가 지정된 모든 페이지에서 집계·행의 모드 일치를 검증하고 불일치·지원 상실 때 임의 확대 선택 금지. 기존 기능/버전 처리와 모바일 390px 유지.
- W4 GH-101 client/management/{inventory.ts,inventory.test.ts,reportMode.ts}에서 쿼리 인코딩 및 응답 검증을 구현한다. 기존 서버에서 모드 미지정·집계 없음은 호환한다. 그 외 두 집계는 정확한 키와 음이 아닌 안전 정수이며 합계 안전, 모드에 맞는 행, 각 대수는 해당 페이지 행 수 이상이어야 한다. 기능 상태·버전 상태·보고 상태의 후속 필터가 없으면 선택 집계 또는 전체 합계와 total이 같아야 하며 있으면 total 이상이어야 한다. feature만 지정하면 미보고도 포함하므로 후속 제한이 아니다. 집계와 행의 모순은 503, 권한 오류 우선. GH-100과 합쳐 타입 검사한다.
- W5 GH-101 integration/management/tests/acceptance/report_mode.py. --config server.json --chrome, 기존 check.py·report_control.py 도우미 재사용. 신선한 합성 설정, 390px 실제 OIDC. 미보고 2대 중 pc1 정지 후 관리자와 조회자 집계·조건·선택 해제·진단 제외, 재개 후 복귀, 필터 초기화와 가로 넘침 검증. 합성 환경 외 변경 금지.

#72 종료·통지는 별도다. 정지는 장애 복구를 뜻하지 않는다.

## 독립 검토 반영

- 각 집계의 최소치는 해당 페이지에서 그 모드인 행의 수다. 전체 행 수와 각각 비교하지 않는다. 첫 조건이 전체이고 후속 필터로 결과가 줄어든 경우도 허용한다.
- 관리 보고 모드와 진단의 정지 기기 제외 안내는 reportModeCounts를 지원하는 서버에서만 표시한다. 미지원 서버에는 두 항목을 모두 숨긴다. 필터를 지정한 뒤 지원을 잃으면 기존 선택을 비우고 오류로 처리한다.
- 검토 근거에는 같은 사업장 설치본의 0보다 큰 report_control.revision을 결정적 순서로 반영한다. 정지 중인 설치본도 이 전이 근거에는 포함한다. 동일 집합이 다시 나타나도 이전 확인이 되살아나지 않아야 한다. 전이 이력이 전혀 없다면 기존 해시 입력을 보존한다.
