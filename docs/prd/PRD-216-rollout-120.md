# PRD-216 · 120대 설치 전 점검과 112대 시험군 후속 보고

#70 #71 관리자가 선택한 120대를 단일 요청으로 조회하고 8대 제외 후 같은 OS·아키텍처·목표 버전의 112대를 5·20·40·47 순으로 검토한다. 후속 조회도 최초 대상 순서와 단계를 유지한다. 설치 전 점검만 100대에서 120대로 확장한다. 정책 미리보기·편집·작업 발행 등 다른 한도, 32KiB 본문·권한·세대·선택 검증, 개인 모드는 변경하지 않는다. 실제 배포·설치·호환성·서명·자동 확대 판정 없음.

- W1 integration/management/server/http.mjs와 integration/management/server.test.mjs 단독. preflightPreviewBody에만 120 허용. 공유 validVersionedTargets 기본 100 유지, 다른 호출부 영향 검사. HTTPS 기존 테스트에 120 허용, 121 거부, 중복과 기타 API 상한 보존.
- W2 integration/management/registry/bulk-preflight.mjs와 integration/management/bulk-preflight.test.mjs 단독. 상한 120. 120 순서 및 버전 근거 포함 대조, 121 거부, 마지막 대상 stale 시 전체 차단 검증.
- W3 client/management/bulkPreflight.ts와 client/management/bulkPreflight.test.ts 단독. 설치 전 점검 어댑터 120 허용 121 거부. 마지막 대상까지 검증하고 다른 API 한도 불변.
- W4 client/src/components/management/BulkPreflight.tsx, rolloutPlan.ts 및 client/tests/management/bulkPreflight.test.ts 단독. 화면 안내·요청·초안 상한 120, 121 거부 검증. 기존 KLIC. 단계 크기·순서 유지.
- W5 client/tests/management/rolloutPlan.test.ts와 신규 client/tests/management/rollout120.test.ts 단독. 기존 101 거부를 121로 변경, 경계 100·101·120 허용. 120 중 8 제외, 5·20·40·47, 후속 최초 제외 보존·단계 고정, 19/20과 39/40, 미확인 포함 및 단계별 분모 검증.
- W6 integration/management/README.md 단독. 120대 설치 전 점검 전용 경계와 다른 API 상한 유지, 대상 고정·단일 요청, 단계 예시와 실제 배포 한계, 구 서버 100대 제한 안내.
- 메인 OIDC·mTLS 합성 320px Chrome 120대 선택, 최초 8 제외와 112대 단계 고정, 재조회 및 테스트. 실제 15분 내 설치·정상 재보고·실패율 검증으로 간주하지 않는다.

W3 범위 확장 · client/management/inventory.ts의 previewPreflight 호출만 120대로 지정한다. 공유 validBulkPreflightRequest의 기본값은 100 유지, batchWatch 변경 금지. 기존 작업 발행 경계 회귀 확인.
