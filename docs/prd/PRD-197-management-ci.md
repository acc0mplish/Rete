# PRD-197 · 조직 콘솔과 관리 서버의 CI 검증 공백 해소

#52 #40. 기준 90a5674에서 로컬 하네스만 관리 서버·콘솔 스위트를 실행한다. 기존 CI의 npm test는 하위 관리 테스트를 포함하지 않고 client/tsconfig.json의 tsc --listFilesOnly에도 management/main.tsx가 없다. 운영 콘솔 진입점·어댑터 타입 오류와 두 스위트의 실패가 CI에 반영되어야 한다. 승인된 릴리스나 M2 완료로 간주하지 않는다.

- W1 .github/workflows/ci.yml 단독. 독립 management-tests job 추가. 다른 jobs·permissions·기존 Node 24 유지, ubuntu-latest, timeout-minutes 30, checkout@v6, setup-node@v6 node-version: 26 및 npm cache 두 lockfile. OpenSSL 확인. client 및 integration/management 각각 npm ci --no-audit --no-fund. client에서 npm run typecheck. 루트에서 node --test "integration/management/*.test.mjs" "integration/management/registry/*.test.mjs", client에서 node --test "tests/management/*.test.ts" "management/*.test.ts". 각 명령 독립 step, 오류 무시 금지. 두 묶음 실행 전 루트에서 node --input-type=module -e 로 verify.mjs의 managementSourcesPresent를 사용해 양쪽 glob 확인. 배포·외부 자격 변경 없음.
- W2 client/tsconfig.json과 client/tests/management-typecheck.test.ts 단독. 기존 strict, noEmit 유지하고 include에 management/main.tsx 추가. Node 시험에서 process.execPath로 설치된 typescript/bin/tsc --listFilesOnly -p tsconfig.json 실행, 경로 정규화 후 management/main.tsx 및 management/inventory.ts, src/components/management/ManagementShell.tsx 참여를 확인한다. 임시 유형 우회 없음.
- W3 scripts/harness/harness.test.mjs 단독. 실제 ci.yml의 management-tests job에 대해 Node 26, OpenSSL, 양쪽 npm ci 및 typecheck, SUITES와 동일한 각 디렉터리·두 glob의 명령 및 managementSourcesPresent 사전검사 일치 회귀. 기존 검사 보존. 다른 job을 잘못 읽지 않는다.
- W4 scripts/harness/README.md 단독. 관리 스위트와 CI job의 대응, 운영 진입점 타입 검사와 로컬 재현·원격 CI 구분. 기존 미실행 안내 유지.
- W5 docs/prd/M2-gate-report.md 단독. 메인이 검증 후 제공하는 SHA와 수치로 갱신, 미실행과 차단 구분. 과거 기록 유지.
- 메인 현행 통합 기준 full, 개별 관리 두 묶음 건수 대조, 카탈로그·프로필과 GitHub 상태 비교. #76은 설치본, #133 #143은 동결 레지스트리 정식 등록과 실제 노출 조건이 남았는지 확인한다. 동결 시드·릴리스 승인 변경 금지.
