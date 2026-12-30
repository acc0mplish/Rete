# M3 정책·감사 시험 판정

## 2026-12-30 · #52·54·55

[PRD-3 §9·16](PRD-3-policy-entitlement.md)의 로컬 시험 조건인 정책 합성표, 즉시 거부, 만료 뒤 유지 시간 검사를 통과했다. 검증 대상은 `8c8f07331c15015c0084d10920760c23a4bb4320`이고 Git 트리는 `3bddaf97b049bb1cf7a8f055ca0e4c9d96606304`다. 아래 검사 전후에 같은 트리와 깨끗한 작업 폴더를 확인했다. 두 명이 같은 소스를 독립적으로 대조했다.

| 조건 | 근거와 관측 |
|---|---|
| 정책 합성 | `decision_table` 43셀과 `policy_fixture_corpus`의 E-05 합성 18행을 대조했다. 거부 우선순위, 승인 대기, 읽기 전용 제약, 시간 상한 최솟값, 태그와 상대 기기 제한을 검증했다. `policy_bundle`은 같은 키의 값 또는 잠금 사유가 충돌하면 어느 쪽도 적용하지 않고 거부한다. |
| 즉시 거부 | 실행 중 거부와 고정 설정 충돌은 정책 적용 단계에 관계없이 중단 지시를 낸다. `managed_policy_lifecycle`에서 기존 실행을 한 번만 종료하고 다른 모듈과 기본 세션은 유지했다. 등록·발급자·기기·상대 기기 폐기 및 바뀐 실행 토큰을 대조했다. |
| 정책 만료 | 폐기와 만료가 충돌하는 18행, 72시간 경계와 1초 뒤, 폐기 자료 역행을 대조했다. 서명 검증기와 현재 등록을 사용했다. 정책 저장소에 남은 제한과 다음 세션부터 적용할 설정을 구분한다. |
| 감사 기록 | 로컬 저장소 및 감사 수집에서 순번 누락, 중복·충돌, 재시작, 발급·수신 범위 불일치, 두 쓰기 구간 사이의 변경을 거부하거나 중복으로 처리했다. 수집 기록만으로 특정 정책이 실제로 집행됐다고 판정할 수 없다. |

## 재현과 추가 회귀

저장소 루트에서 개발용 Forge 환경과 준비된 캐시를 사용한다. 검사 대상 세트별로 `rete-module` 83건, `rete-audit` 45건, Node 85건이 통과했다. 실패·제외는 없었다. 명령어의 쉘은 Bash 또는 Zsh다.

```bash
cargo test --offline --locked -p rete-module --test decision_table --test policy_bundle --test managed_policy_lifecycle --test organization_policy_timing --test policy_fixture_corpus --test identity_trust --test lifecycle_hooks --test pending_lifecycle
cargo test --offline --locked -p rete-audit --test audit_corpus --test storage_io --test fail_closed --test paths_permissions --test grant_ledger
node --test --test-concurrency=4 integration/management/{audit-lifecycle,audit-synthetic-reconciliation,device-audit,device-audit-checkpoints,device-audit-replay,policy-audit-intake,policy-audit-race,policy-release,policy-delivery,policy-delivery-restart,policy-freshness,policy-issued,policy-preview}.test.mjs integration/management/registry/device-audit*.test.mjs scripts/harness/management-prerequisites.test.mjs
```

독립 검토에서 실행이 지속되는 동안 재평가할 때마다 종료 시각이 밀릴 수 있음을 발견했다. PRD-676에서 실행을 시작할 때 유효한 절대 만료 시각을 저장한다. 수정 후 위 기준 커밋의 원본 모듈과 새 테스트를 내용 해시로 고정해 재현했다. 원본에서는 30초에 필요한 중단 지시 1건이 0건이었다. 수정본에서는 29초에 유지하고 30초에 한 번 중단했으며 재실행은 새 제한을 사용했다. 잘못된 폐기 동기화 시각과 등록 증명 경계도 보강했다. 수정본의 수명 주기·등록 시각·번들·코퍼스 네 시험군 53건과 하네스 회귀 34건을 별도로 확인했다. 이 결과에는 앞서 실행한 시험과 겹치는 항목이 있다.

## 운영 경계

- [예외 검토](M3-policy-exception-review.md)는 목적과 대상이 일치하는 요청별 관리자 확인·감사 기록을 요구한다. 실제 OS 관리자 인증, 만료된 거부의 해제나 운영 권한 부여는 제공하지 않는다.
- 당시 실제 장치에서 프로세스 중단부터 감사 저장까지의 일괄 검증과 고정 설정 잠금 사유 화면은 미검증이었다. 예외 검토와 정책 수집의 합성 결과를 실사용 인증이나 배포 근거로 사용하지 않는다.

## 2026-12-30 · GH-54 로컬 통합

`8c8f0733` 기준 검증과 PRD-676 보강 이후, `bd93dcdc`에서 GH-54a~d 네 선행 작업의 로컬 통합을 확인했다.

- a는 등록 정책 수명 주기와 즉시 거부, b는 로컬 감사 수집, c는 만료 정책 예외 자격의 관리자 검토 영수증이다. b의 수신 범위 감사는 수집된 근거를 기록한다. 실제 권한은 실행 시점의 인증·현재 범위·정책 검사로 판정한다.
- d는 조직 디렉터리, 관리자 복구 검토, 역할·기기 범위 분리, 예약 작업 재검사, 등록부 조회와 조직 콘솔을 연결했다. 코디네이터 확인 기준 조직 범위 Node 85건, 웹 컴포넌트 10건, 하네스 9건, 독립 적대 검토 2인과 로컬 병합이 통과했다.
- 서명된 로컬 OIDC 관리자 MFA로 로그인했다. 현재 권한 철회에 따른 401과 재로그인 응답을 Chrome의 실제 웹 파서와 조직 화면에 전달해 이전 행 숨김과 새 세션 표시를 확인했다. 한영 패널은 320px·1280px에서 확인했다.

저장소 루트의 로컬 합성 재현 명령이다. 기존 클라이언트 의존성과 Chrome 환경을 사용한다.

```bash
node --test integration/management/organization-*.test.mjs integration/management/organization/*.test.mjs
node --test client/tests/management/organization-access.test.ts
source ./.local/rete-forge/activate && node --test scripts/harness/{management-prerequisites,explicit-scope,part-scope}.test.mjs
python3 client/tests/browser/check_organization_access.py
python3 client/tests/browser/organization_access_transport.py
```

당시 검증은 프로세스 메모리의 합성 조직에 한정했다. 아래 후속 검증은 이 시점의 기록과 구분한다.

## 2026-12-30 · GH-54e~k와 PRD-820의 로컬 재시작 검증

- `c88040cc`·`b583b876`에서 팀 구성원 배정·편집과 SQLite 재시작을 확인했다. `8e23f698`에서 복구 검토자별로 서명된 관리자 세션을 확인했다. 복구 검토 결과만으로 계정을 바꾸지 않는다.
- `fbe47d16`·`5dc5a772`에서 부여된 범위의 기기 목록·상세·내보내기와 팀 관리 화면을 연결했다. 로컬 OIDC MFA 세션으로 팀과 기기를 함께 조회한다. 기기 보고의 운영체제, 버전, 마지막 수신 시각을 표시한다.
- `4bc78ef9`·`5c93ed9b`에서 요청자와 승인자의 현재 세션, 역할, 기기 범위를 예약 실행 직전에 다시 확인했다. SQLite에는 합성 OIDC·LDAP 디렉터리의 역할·동기화 상태를 보존한다. 호출자가 공급자별로 동기화를 실행한다. 5분을 넘긴 자료로 권한을 인정하지 않는다. 저장소 세대의 하한은 호출자가 관리한다.
- PRD-820은 서명된 두 관리자 세션과 같은 등록부·디렉터리로 작업을 승인한 뒤 권한을 회수했다. 저장소를 다시 열어도 기존 쿠키, 이전 배정 요청과 승인된 작업을 재사용할 수 없었다. 동기화·재로그인한 뒤 새 배정과 별도 승인자의 검토 기록만 성공했다. 설치 ID와 세대는 유지됐다. 이 검토는 기기에서 명령을 실행하지 않는다.

통합된 소스의 루트에서 실행한다. `client`와 `integration/management`의 Node 의존성, OpenSSL, Python Playwright와 Chromium이 필요하다. 로컬 HTTPS와 임시 프로필에서만 합성 조직을 연다. `--open`을 생략하면 화면 검증 후 종료한다. 대화형 창은 탭을 닫거나 5분이 지나면 종료한다.

```bash
node --test --test-concurrency=4 integration/management/organization-*.test.mjs integration/management/organization/*.test.mjs
node --test client/tests/management/organization*.test.ts
python3 -B client/tests/browser/check_organization_workspace.py --open
```

외부 IdP·LDAP 운영 동기화, 실제 관리자 복구와 권한 부여, 원격 변경, 실사용자 데이터와 금고 자격 증명 접속은 검증하지 않았다. PRD-3 §16의 기존 판정, [M2 출시 판정](M2-gate-report.md), M5 진입 조건, #55 운영 권한과 #115 금고 접속의 선행 조건은 그대로 유지한다.

## 2026-12-30 · PRD-843~848 종료 잠금의 고정 사유

기존 호스트 정책 수신 경로에서 검증한 `core.host`의 `lock_on_end`에 한해 적용할 값과 사유를 조회한다. 화면에는 기기의 실제 값을 유지하고 고정값과 다르면 차이를 알린다. 고정·충돌·확인 불가 상태에서 설정 변경을 막고, 트레이 항목을 비활성화한다. 충돌 시 어느 한쪽 사유를 임의로 선택하지 않는다. 거부된 수신으로 기존 제한을 해제하지 않는다.

로컬 검증에서 정책 번들 18건과 조직 적용 시점 14건을 확인했다. 한 프로세스에서 여러 호스트가 정책을 받아도 한쪽의 해제로 다른 쪽 제한이 풀리지 않는지, 폐기된 정책의 사유가 지워지는지 검사했다. 표시를 읽는 도중 정책을 바꿔도 검사와 저장이 멈추지 않도록 표시 갱신을 분리했다. macOS와 격리 Linux의 호스트 검사 각 61건, 합성 한영 Chromium의 320px·1280px 화면, Windows GNU 테스트 코드와 실행 파일 교차 빌드를 확인했다.

정책 수신으로 저장된 기기 설정을 덮어쓰거나 OS 잠금을 실행하지 않는다. 이 결과는 수신된 정책에 따른 변경 제한과 사유 표시만 다룬다. 실제 장치 종료 잠금, Windows 서비스 실행, 운영 조직의 정책 발급, 모든 설정에 대한 강제 적용·재시작 복구는 검증 범위 밖이다.
