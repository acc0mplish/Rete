# PRD-164 · 조직 관리 회귀 검사를 전체 하네스에 포함 (#52, #101)

기준 5b3ac10에서 기존 client-ui는 client/tests 직속만 실행한다. 서버 통합 시험과 조직 콘솔 시험은 별도 실행해야 하며 변경 검증에서도 누락된다. 합성 환경만 사용하여 누락을 해소하고 M2 판정 근거를 갱신한다.

- scripts/harness/verify.mjs SUITES에 management-server와 management-console 두 묶음을 추가한다. 전체 검사뿐 아니라 integration/management/ 변경 시 두 묶음 모두, client/management/, client/src/components/management/, client/tests/management/, client/package.json·package-lock.json 변경 시 management-console을 실행한다. 하네스나 무관한 문서만 바뀐 경우 새 묶음을 강제하지 않는다.
- 루트에서 node --test "integration/management/*.test.mjs" "integration/management/registry/*.test.mjs", client에서 node --test "tests/management/*.test.ts" "management/*.test.ts" 실행. Node 26 자체 glob 사용. 임의 경로 실행, 테스트 부재로 인한 전체 자동 탐색, 셸 확장 의존 금지. 각 묶음의 node_modules 부재 시 해당 npm ci 경로를 안내하고 unrun 기록. 0건·실패·증거 처리와 기존 suites 유지. 네트워크가 필요한 브라우저 인수 시험은 별도.
- W1 scripts/harness/verify.mjs 단독. W2 scripts/harness/harness.test.mjs 경로 선택·명령·의존성 누락 회귀 추가. W3 scripts/harness/README.md 두 묶음, Node 26 준비와 별도 브라우저 검사 설명. W4 docs/prd/M2-gate-report.md만, 메인 제공 근거로 기준 SHA·검사 결과 갱신. 제품 단계·릴리스 판정·과거 기록 변경 금지.
- 메인은 기존 기준선과 최종 통합 커밋 각각 full 검증한다. 실제 로컬 CI 검사와 원격 CI, 미실행 모바일 및 실기기·서명 차단을 구분한다. 운영 적용·푸시·이슈 종료 없음.

## 검토 반영
- client/package.json 변경은 두 묶음을 모두 선택한다. 서버는 OpenSSL CLI 부재 시 unrun. 양쪽 의존성 확인은 각 SUITES의 blocked(root)에서 처리한다.
- W1 export function managementSourcesPresent(root, name) 제공. management-server 또는 management-console 각각 지정한 두 glob 모두 매칭되는 일반 파일이 있을 때만 true. 의존성이 있는 선택된 관리 묶음에서 한 경로라도 비면 실행 전 fail로 기록한다. 기존 비관리 묶음 동작 유지.
- W2 위 함수를 가져와 임시 폴더에서 각 경로 하나만 비어 있는 경우와 모두 있는 경우를 검증한다. OpenSSL 부재 검사는 실제 명령 부재를 합성하고 원래 환경을 복원한다. W3도 명령·범위·누락 동작 반영.
- 최종 통합 full의 JSON에서 두 관리 묶음 각각 state pass, count 양수 및 명시적 실행 건수와 일치, dirty false와 SHA 일치를 검증한다. 전체 명령 종료 코드만으로 판정하지 않는다.
