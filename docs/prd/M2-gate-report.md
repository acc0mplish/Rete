# M2 게이트 검증 보고서

**판정 보류.** 2026-12-27 M2-11(#52) 및 M2 Epic(#40)의 선행 증거는 `8143dd4` 스냅샷에 근거한다. 당시 진입 근거, 단계 값, 로컬 이슈 상태를 확인했다. PRD-886~889에서 전체 19개 프로필의 로컬 검증 결과를 갱신했다. 최종 원격 CI·설치·실기기·Apple 서명과 제품 결정이 남았다. 판정 기준은 [PRD-3 §16](PRD-3-policy-entitlement.md), [M2-11 수용 기준 및 §2 체크리스트](M2-issues.md)다.

## 2026-12-30 KST · PRD-886~889 산출물 대조

제품과 검증 코드의 기준은 `262e827e4eb96a78b0c7867659f5010dc0972c1b`이며 트리는 `c9354bebd58740aa9e57f3cce47af64b2ce3ef9e`이다. 로컬에서 실제로 빌드한 15개 데스크톱 패키지의 필수 포함 검사가 통과했고 제외 대상 위반은 0건이다. 이번 검증에는 Windows 네이티브 실행, 설치본 교체, 출시 서명과 원격 CI 결과가 포함되지 않는다.

| 검증 대상 | 실행 환경 | 결과 |
|---|---|---|
| 필수 12개 | 아래 데스크톱 3종별 controller, agent, test-no-mic, test-no-terminal | 12개 통과, 제외 대상 위반 0건 |
| 추가 full 3개 | macOS ARM64, Linux ARM64, Windows x86_64 GNU 교차 빌드 | 3개 통과, 제외 대상 위반 0건 |
| 나머지 4개 | Android·iOS 시드와 바인딩 컴파일, 웹·중계 서버 시드 | 4개 통과 |
| 음성 대조 | 별도 복사본의 agent-macos에 window_size.rs의 화면 전용 소유권 증거 추가 | 해당 프로필만 실패, 전체 명령 종료 코드 1 |

### 원인과 수정

`3648ecd7`에서 macOS agent가 컴파일한 소스 중 `windows_readiness.rs`와 `status/lock_on_end.rs`가 화면 전용 디렉터리의 잔여 파일로 잘못 분류됐다. 전자는 공통 CLI의 요청 분기이며 후자는 공통 상태 형식이다. 실제 Windows 설치 상태를 읽는 기능은 Windows full로 제한된다. 두 경로만 공용으로 선언해 [PRD-1 제7장](PRD-1-module-foundation.md)의 공유 경로가 13개에서 15개로 늘었다.

- 수정 전에는 실제 패키징과 소유권·인벤토리 회귀 검사가 실패했다. 수정 후 같은 의존 목록과 세 운영체제의 새 agent 빌드에서 두 파일이 모두 공용으로 분류됐다. 별도 화면 전용 파일과 같은 디렉터리의 다른 파일은 계속 제외한다.
- 61개 시드를 직전 커밋과 비교했다. 두 파일이 `core.host`의 host·agent와 `core.ui-shell`의 local에 들어간 6개 경로 값만 달라졌다. 역할 의존 표, 산출물 수집기, 패키지 거부 조건은 보존했다.
- 소유권 3건, 인벤토리 23건, 패키징 13건, 단일 출처 28건, 개명 준비 31건과 업데이트 서명 스크립트 17건이 통과했다. Rust 모듈 기본·터미널 제외 구성 각 277건, TypeScript·Swift·Kotlin 바인딩에서 경로 15개와 등록 61개를 확인했다.

### 판정과 재현

`run_gates.py --baseline-ref main`의 기준은 `b157c15d`이다. XcodeGen으로 만든 프로젝트와 권한 파일이 소스 검사에 남았을 때 식별자 중복 15건이 감지됐다. 이 실행에서 생성한 파일 8개를 소스 트리 밖에 보관하고 검사 예외를 추가하지 않은 상태에서 14개가 모두 통과했다. 같은 소스의 역할 경로와 시드 동결 확인 후 아래 명령으로 검증했다. `$cells`에는 개별 빌드의 번들, 바인딩 결과와 패키징 매니페스트를 둔다.

```sh
python3 scripts/ci/profile_packaging.py --verify-artifacts --cells-root "$cells"
python3 scripts/ci/run_profile_matrix.py --final --root . --artifacts-root "$cells" \
  --out m0-17-final-matrix.json --enforce-gate --seed-freeze-verified
```

최종 결과는 19개 통과, 필수 12개 통과, 실패·미실행 0개다. `m0-17-final-matrix.json` SHA-256은 `a38ede7d9de06bb418444edeed60d91b83abcea8dfd99d3fe4d9dccc94c549a8`이다. 실행 파일과 패키지의 해시를 대조한 로컬 목록 `verified-profiles.json` SHA-256은 `ceafea4281749d5b07805f4387c0864ac6990f9576e0b916a2984286d8b6ea1e`이다.

### 모바일 검증 범위

XcodeGen 2.49.1과 Xcode 27.3에서 저장소의 Rust 빌드 단계로 새 시뮬레이터 라이브러리를 만들었다. 전용 iOS 시뮬레이터에서 기본 시험 135건이 통과했으며 생략은 0건이다. 이전에 별도로 추가해 실행한 합성 키체인 사례는 이 수에 포함하지 않았다.

Android는 SDK와 NDK가 없는 환경에서 프로젝트 Kotlin 소스 24개 중 전체 파일 20개와 필요한 선언을 그대로 발췌한 4개를 JVM에서 컴파일했다. 기존 JUnit 21개 클래스의 172건과 두 공유 상태 진입점의 관리 등록부 왕복 시험이 통과했다. 정식 Android 앱 빌드, 실기기와 배포용 IPA 검증이 남았다.

## 2026-12-30 KST · PRD-766~768 모듈 이주와 호스트 세션 판정

- 로더가 시작 시 보고한 이주 실패는 해당 호스트의 새 마이크·클립보드 파일·터미널 요청에서 계속 거부한다. 정책 허용, 실행 중 켜기 및 정상 호스트와의 분리, 복구 후 새 호스트에서 허용을 확인했다.
- 기본판 14건·터미널 제외판 13건을 통과했다. 제외판은 시험용 보고서로 호스트 판정을 검증했다. [이주 보고서 §3.3.1](M2-07-data-migration-report.md)에 검증 범위와 남은 조건을 기록했다. Windows ACL, 설치본 교체, 실기기, 정식 서명·공증과 원격 CI를 포함한 게이트 ③ 및 전체 판정은 보류한다.

## 2026-12-30 KST · PRD-739·740 서버 DB 볼륨 이주 검증

- `60371989`의 Linux ARM64 서버와 새 Docker 볼륨에서 컨테이너를 교체하며 이주·재실행·충돌 거부·백업 복원·재이주를 확인했다. WAL의 커밋 행과 권한·파일 해시도 대조했다. 서버 CLI 시험 15건 통과. [이주 보고서](M2-07-data-migration-report.md)의 §3.1.1에 기록했다.
- 격리된 합성 DB에서 검증했다. Windows ACL과 기존 설치본 교체, 최종 배포 이미지·운영 볼륨 검증은 남았다.

## 2026-12-30 KST · PRD-713·714·723 웹 호환성과 등록 계약 검증

- `04ec2e01` 제품 코드에서 모듈·링크 계약 12+8건, 훅 4+6건을 재검증했다. 단일 출처 검사기 28건·개명 준비 검사기 31건도 통과했다.
- [등록과 권한 판정](M2-04-capability-contract-traceability.md#310-m2-02-등록-결과와-권한-판정)에서 기존 Optional 20종과 프로필 19셀의 역할·플랫폼 조합 2,400개를 분류하고 세션 거부, 광고 및 코어 연속성을 검사했다. 신규 계약은 기본·터미널 제외 구성 모두 통과했다.
- 실제 Chrome의 제어 측 호환성 안내 및 재접속 6건과 P9의 제어 경로 5개를 확인했다. [브라우저 검증과 한계](M2-04-capability-contract-traceability.md#39-controller-web-브라우저-검증)를 결정 기록 §7.3에 반영했다. 상대와 장치는 합성이며 실제 원격 연결 및 출시 판정은 보류한다.

## 2026-12-30 KST · PRD-697/704 로컬 패키지 검증

- 검증 커밋 `78c19d4abb85c10439623fa6af29d033b0ad97ec`, 트리 `9c597f33af8597044aea36c482f48f39942bf87e`. 이 SHA의 원격 실행 0건. GitHub #41–#51 `CLOSED`, #40·#52 `OPEN`. DEV-Cache `verified-profiles.json` SHA256 `1d45c01ed20e5ddef4e819e5a3957c1e0e340f6e777ead90f0935b42e5507b9a`.
- `run_matrix_cell.py` macOS ARM64·Linux ARM64 실빌드, macOS에서 `x86_64-pc-windows-gnu` PE 교차 빌드. 동일 수집기·검증기 사용. Windows 실행 및 네이티브/MSVC 러너 미검증.
- `profile_packaging.py --verify-artifacts --cells-root <cells>` 19/19 통과. 필수 12셀(controller·agent·test-no-terminal·test-no-mic × 3)과 유예 full 3셀의 실제 스테이징 패키지 바이너리에서 필수 포함 확인·제외 위반 0건. 유예 4셀은 시드만 확인(controller-android/ios는 Rust 바인딩 컴파일, relay-server, web-console-web-server). 설치 프로그램·네이티브 모바일 앱 미검증.
- macOS agent 공유 CLI 파일 3개 소유권 반영(10→13), 혼합 UI 거부. Windows `test-no-terminal` 바이너리의 `SetRemoteTerminal`·`EndTerminal` 각 2회에서 0회로 감소. 같은 커밋의 full은 각 7회. 바이너리 검사는 코드 실행 여부를 확인하지 않았다.
- `cargo test -p rete-module --tests`, `cargo test -p rete-module --tests --features test-no-terminal` 각 276건 통과. TS·Swift·Kotlin 독립 검증에서 61개 레코드·역할 경로 9개·terminal 동작 유지.
- `run_gates.py --baseline-ref main`(`b157c15`) 14/14 통과. 식별자 unexpected 0, 부록 E 미해결 0, 계약 12+8, `entitlement_hooks` 4, `lifecycle_hooks` 6, 감사 `migration`·서버 `db_migrate_cli` 각 15, `sign-update` 17, 문서 검사 및 인벤토리 20×11 통과. 로컬 합성 검증이다.

## 2026-12-30 KST · PRD-660 로컬 재검증

기준 커밋은 `e4004d3e44219a8364b4dc801dbef43a972d5516`이다. 검사 전후 작업 트리가 깨끗했고 Git 트리 ID는 `e92e3f1648c4a284e8ee99063c782d94cafe26bd`였다.

- **게이트 ②** · `rete-module` 계약 12건, `rete-link` 계약 8건이 모두 통과했다. 예전 시드 기대값 실패와 관련된 `entitlement_hooks` 4건과 `lifecycle_hooks` 6건도 모두 통과했다. 실제 제품 조합별 진입과 거절 확인은 남아 있다.
- **게이트 ③** · `rete-audit`의 `migration` 15건 및 `rete-server`의 `db_migrate_cli` 15건이 통과했다. Windows ACL과 기존 설치본 교체, 실제 운영 볼륨 복구는 검증하지 않았다.
- **게이트 ⑤** · `check_identity_single_source.py --check --root .`와 `check_rename_readiness.py --check`에서 예상 밖 식별자와 허용 목록 밖 개명 대상이 모두 0건이었다. 부록 E 미해결 결정은 0건이었다. `sign-update.test.mjs` 17건과 문서·부록 검사도 통과했다. 최종 패키지 식별자 대조와 서명 확인은 별도다.

게이트 ①의 12개 실물 산출물, 게이트 ④의 Apple 배포 서명·공증, 최종 원격 CI와 제품 결정은 계속 보류한다. M3 등록·정책·감사 검증용 작업은 로컬 합성 자료만 처리한다. 이 보고서는 #55 조직 권한 부여, #115 접속, M5 진입이나 출시를 승인하지 않는다.

## 2026-12-29 KST · PRD-251 기준선 및 로컬 후보 검증

- `lanes/integration` 기준선 `2ed5e0649f84ebe12cf5639d64c140b4e0282f40`에서 `python3 -B scripts/ci/run_gates.py --baseline-ref main --out-dir <temporary>` 14/14 통과. `gh run list -R acc0mplish/Rete --commit 2ed5e0649f84ebe12cf5639d64c140b4e0282f40` 조회 결과 CI 실행 0건.
- PRD-251 로컬 후보에서 같은 게이트 명령을 별도 실행해 `manifest-drift` 포함 14/14 통과. 모듈 스크립트 단위 테스트 86건 통과.
- GitHub 항목 33건은 격리 후보 31건(UX 20건, 제안 11건)과 기존 상위 항목 참조 2건으로 대조했다. 운영 시드 61개, 광고 18/21, tombstone 14개는 그대로 유지됐다.

M2 판정은 보류한다. 원격 CI·서명·실기기 검증 증거는 미확보다.

## 2026-12-28 KST · PRD-197 기준선 검증

코디네이터가 깨끗한 `lanes/integration` 기준선 `90a5674ee28b2e9d970927044f604a6b0f103c8b`에서 확인했다.

- `RUST_TEST_THREADS=1 node .lanes/_integration/scripts/harness/parallel.mjs full`은 exit 0, `rules:"pass"`, `all:true`, `dirty:false`였다. 스위트 11개 통과·실패 0개·미실행 2개. Android SDK와 iOS 생성 Xcode 프로젝트를 사용할 수 없었다. 증거는 `.git/rete-lanes/evidence/90a5674ee28b2e9d970927044f604a6b0f103c8b.json`에 있다.
- 통과 건수는 `harness` 69, `python` 275, `scripts` 44, `rust` 1084, `link-wire-only` 65, `web` 29, `client-ui` 632, `client-rust` 353이다. `management-server` 1376건과 `management-console` 1306건은 각각 독립 실행 결과와 일치했다. `ci-gates`는 통과했고 건수는 `null`이다.
- 별도 실행한 `python3 -B scripts/ci/run_gates.py --baseline-ref main --out-dir <temporary>`는 `manifest-drift`를 포함해 14/14 통과했고 식별자 검사 `unexpected 0`을 확인했다. PRD-1 §7의 5개 프로필 단계 M2는 JSON과 Rust `Stage(2)`에 일치했다. 매트릭스 `--check`와 `--validate-contract`는 전체 19셀·게이트 12셀·유예 7셀을 확인했다.
- GitHub에서 이 SHA의 CI 실행은 0건이었다. #35·#37·#39·#41–#51은 종료, #40·#52는 열려 있다. PRD-197 후보 워크플로 단계는 로컬 재현에서 통과했으며 원격 실행 증거는 미확보다.

M2 판정은 보류한다. 최종 SHA의 원격 CI, 실제 패키징·실기기·서명 증거와 제품·릴리스 결정이 남았다.

## 2026-12-28 KST · PRD-164 기준선 검증

코디네이터가 깨끗한 `lanes/integration`의 `5b3ac10634c6f1de9a8a2b21eaf5f513ada030f0`에서 확인했다.

- 기존 `RUST_TEST_THREADS=1 node scripts/harness/parallel.mjs full`은 스위트 9개 통과·실패 0개·미실행 2개. 통과 건수는 `harness` 60, `python` 248, `scripts` 44, `rust` 1084, `link-wire-only` 65, `web` 29, `client-ui` 535, `client-rust` 353이다. `ci-gates`는 통과했고 세부 건수는 미제공이다. Android SDK는 감지되지 않았다. iOS는 `Rete.xcodeproj`와 `xcodegen`이 없었고 Xcode 27.3에서 사용 가능한 런타임이 없었다.
- 같은 SHA의 별도 로컬 검증에서 `client`의 `npm ci --no-audit --no-fund` 후 `node scripts/build-riv-web.mjs`가 성공했다. `python3 -B scripts/ci/run_gates.py --baseline-ref main --out-dir <임시 디렉터리>`는 `main`(`b157c15`) 대비 14/14 통과했다. 식별자 검사 `unexpected 0`, 프로필 오라클 전체 19셀·게이트 12셀·유예 7셀, 계약 러너 3개, Optional 등록 20종 × 11셀에서 누락·중복 각 0건을 확인했다. 식별자 테스트 28건, 개명 테스트 31건, `node --test .github/scripts/sign-update.test.mjs` 17건이 통과했다.
- Node v26.5.1 별도 실행에서 루트의 `node --test "integration/management/*.test.mjs" "integration/management/registry/*.test.mjs"`로 `management-server` 1,300건, `client`의 `node --test "tests/management/*.test.ts" "management/*.test.ts"`로 `management-console` 1,136건이 통과했다. 새 합성 HTTPS OIDC 환경의 Chrome 인수 시험 `session_lifecycle.py`, `active_filters.py`, `detail_return.py`도 `--chrome`으로 통과했다.
- 원격 조회에서 `gh run list --commit 5b3ac10634c6f1de9a8a2b21eaf5f513ada030f0` 실행 0건. #35·#37·#39 및 #41–#51은 `CLOSED`, #40·#52는 `OPEN`이었다.

당시 M2 판정은 보류했다. 보고서 반영 후 최종 통합 SHA의 별도 `full` 검증에서 깨끗한 체크아웃과 SHA 일치, 두 관리 스위트의 통과 및 개별 실행과 일치하는 양수 건수를 확인하는 것이 후속 조건이었다. 해당 로컬 검증은 위 PRD-197 절에 기록했다. 최종 SHA의 원격 CI, 실제 산출물·실기기·Apple 서명 증거는 미확보다.

## 2026-12-28 KST 로컬 검증

코디네이터가 로컬 `lanes/integration`의 깨끗한 기준선 `01df11460f209a8fcea003cac08968d80560d561`에서 확인했다.

- `RUST_TEST_THREADS=2 node scripts/harness/parallel.mjs full`은 exit 0, 스위트 9개 통과·실패 0개·미실행 2개. 테스트 통과 수는 `harness` 60, `python` 248, `scripts` 44, `rust` 1084, `link-wire-only` 65, `web` 29, `client-ui` 461, `client-rust` 351이다. `ci-gates`는 통과했으며 세부 건수는 미제공이다.
- Android는 하네스에서 SDK를 감지하지 못했다. iOS는 `Rete.xcodeproj`가 없고 `xcodegen`을 사용할 수 없었다. Xcode 27.3은 설치됐으나 `xcrun simctl list runtimes -j` 결과에 iOS 런타임이 없었다.
- 같은 기준선에서 `python3 -B docs/prd/check_prd_consistency_v5.py docs/prd`는 `FAIL 0 / WARN 0`, `docs/prd/check_appendices.py docs/prd`는 통과했다. `crates/rete-module/scripts/generate_profile_matrix.py --check`는 전체 19셀·게이트 12셀·유예 7셀과 일치했다. `scripts/ci/run_profile_matrix.py --validate-contract --root .`는 19개 할당·러너 3개·파일럿 계약을 확인했고, `scripts/ci/check_identity_single_source.py --check --root .`는 `unexpected 0`이었다.
- `gh run list --commit 01df11460f209a8fcea003cac08968d80560d561` 조회 결과 실행 0건이며 attempt와 URL도 없다. `gh issue list` 조회 당시 #41–#51은 `CLOSED`, #40과 #52는 `OPEN`이었다.

이 증거는 위 SHA에만 적용한다. M2 판정은 보류하며 실제 빌드·패키징, 실기기, 릴리스, 서명, 상표 확인이 남았다.

## 선행 CI 및 현재 소스 증거

[`95d610d` CI #1](https://github.com/acc0mplish/Rete/actions/runs/52068228643)에서 Client tests, CI Python tests, CI gates, Rust workspace tests의 성공을 확인했다. 조회 당시 전체 실행 상태는 `queued`였다. 이 기록은 기준 커밋의 증거이며 이후 변경된 코드와 릴리스 서명에 대한 검증은 별도로 필요하다.

`8143dd4`에는 `80272ea`의 Rete 개명 잔여 정리와 `b157c15`의 격리 워크트리 검사 제외가 포함된다. 이 SHA의 CI run·attempt 및 결과는 미확보다. 조직 콘솔 인수 시험이 추가됐으며, M2 게이트의 실행 증거는 별도로 수집해야 한다.

## 진입 전제

- **M1 완료 기록 확인.** 2026-12-26 판정은 terminal·mic 파일럿의 PRD-3 §15 전 기준 충족, agent/controller 각 3셀 출하 제외 검사 0건, #35 A안 및 lifecycle seed 결정 A 수락에 근거한다. `165daa0`의 CI attempt #2 성공은 선행 기준선이다. [M1 게이트 보고서](M1-gate-report.md) · [CI 51929584049 attempt #2](https://github.com/acc0mplish/Rete/actions/runs/51929584049/attempts/2)
- **#35 범위 수락 확인.** 외부 endpoint 설정과 `ApprovalTransport` fixture가 승인 범위다. 프로덕션 승인 서버와 HTTP binding은 미구현 후속이다. M1 lifecycle 결정 A는 pure dispatch·host 연결과 당시 seed 61종 빈 선언을 수락했고, 실제 seed 소비는 M2-03으로 이관했다. [#35 승인 결정](M1-approval-org-server-decision.md) · [결정 D7](M2-decision-record.md)
- **M2-01 bulk 검증 기록 확인.** 보고서에 `clipboard.files` 프레임·정책·승인·감사·실행 명령과 §15 미검증 목록을 매핑했다. 후속 `648d2d3`의 CI `51949662577` attempt #1은 매트릭스 게이트를 포함한 22개 잡이 성공했다(14/14 게이트, 19/19 매트릭스). attempt #2는 취소됐다. 이 CI는 선행 SHA의 증거다. [CI attempt #1](https://github.com/acc0mplish/Rete/actions/runs/51949662577/attempts/1) · [CI attempt #2](https://github.com/acc0mplish/Rete/actions/runs/51949662577/attempts/2) [bulk 검증 보고서](M2-01-clipboard-files-report.md) · [M2-01 상태](M2-issues.md)
- **M2-E01 문서 범위 확인.** PRD-rest §12·13·14·17·19 및 결정 추적표가 작성됐다. 2026-12-27 상표·스토어 유예는 이름 집행을 허용한다. 확인 증거와 법적 clearance는 미확인이다. [PRD-rest](PRD-rest-categories.md) · [결정 기록 §7.4](M2-decision-record.md) · [개명 보고서 §4](M2-06-rename-gate-report.md)

## PRD-3 §16 게이트 5항목

| 게이트 | 판정 및 증거 | 최종 확인 조건 |
|---|---|---|
| ① controller·agent·테스트 빌드 산출물 검사 0건 | **로컬 최종 매트릭스 통과.** PRD-886~889 기준 19/19, 필수 12/12, 데스크톱 패키지 15개 위반 0건. 대조본의 agent-macos만 실패했다. | [원격 CI](../../.github/workflows/ci.yml)의 최종 커밋별 번들과 매니페스트, Windows 네이티브 실행, 설치·제거·교체 후 잔여 검사와 모바일 실기기 증거가 필요하다. |
| ② capability 계약 | **로컬 통과.** 계약 12+8, 두 seed 훅 스위트 및 모듈 기본·test-no-terminal 각 277건 통과. 과거 `e844a50`의 신규 계약 테스트는 모듈 12개·링크 8개 통과 기록이 있다. 당시 모듈 전체 스위트는 lifecycle·entitlement seed 기대값 2건 실패했다. [계약 추적표 §3–5](M2-04-capability-contract-traceability.md) | 최종 SHA의 원격 계약·전체 스위트 증거를 확보한다. 로컬 등록·광고·거부·세션 판정과 Chrome에서 확인한 안내를 실제 원격 상대와의 연결에서도 대조한다. |
| ③ 리브랜딩 데이터 이주 | **로컬 부분 통과.** 감사 이주·서버 CLI 각 15건과 Docker 볼륨 5단계 통과. 과거 `6050afe`의 DB·감사 경로, 백업·충돌·롤백 및 fail-closed, 환경변수·도메인 검증 기록이 있다. 이후 `3926be3`에 모듈 소비자 구현이 들어갔다. [이주 보고서 §4·6](M2-07-data-migration-report.md) · [이주 설계](M2-migration-design.md) | 최종 SHA에서 설정·데이터 버전 상승/실패 복원·감사·비활성 모듈·다운그레이드, Windows ACL/서비스 계정, 최종 배포용 Docker 이미지와 볼륨, 설치·업그레이드 후 Rete 경로와 플랫폼 식별자를 확인한다. |
| ④ macOS 공증·iOS 서명 | **외부 차단·미실행.** `87ae122`로 릴리스 경로를 연결했다. 서명된 패키지와 Apple 검증 결과는 미확보다. [서명 증거 §6–8](M2-10-evidence-report.md) | 승인된 릴리스에서 Developer ID/Hardened Runtime 서명, `codesign --verify --deep --strict`, `spctl --assess --type execute`, 앱·DMG `xcrun stapler validate` 및 깨끗한 Mac 설치·실행을 기록한다. iOS는 서명 IPA, 앱/확장 `codesign -dv`, 양쪽 프로비저닝 `security cms -D`, App Group, export·기기 설치/실행 및 게시 증거를 기록한다. 자격 증명 누락 시 unsigned 게시 차단 결과와 키 자료 비커밋 확인을 남긴다. |
| ⑤ 식별자 단일 출처 | **로컬 통과, 최종 CI 미확인.** 14/14, unexpected 0, 부록 E 미해결 0. 과거 `1b205b4`로 차단 게이트 등록. `client/build-identity.json` 기준 로컬 8개 검사 실패 0, unexpected 0, 게이트 목록 14개를 확인했다. [빌드 식별자](../../client/build-identity.json) · [검사기](../../scripts/ci/check_identity_single_source.py) | 최종 SHA의 원격 14개 게이트와 단일 출처 음성 테스트, 빌드 소비 지점 및 실제 산출물의 ID 대조를 기록한다. `80272ea`에 개명 잔여 0건 기록이 있다. |

## 범위와 이슈 대조

아래 표의 상태는 PRD-697/704에서 확인한 GitHub 상태다. 과거 대조는 `8143dd4`의 [로컬 harness 스냅샷 `githubStates`](../../scripts/harness/issues.json)에 근거한다. 2026-12-28 원격 조회 결과는 위 로컬 검증 절에 기록했다. `CLOSED`는 이슈 상태이며 릴리스 승인 증거로 사용하지 않는다. [이슈 매핑](M2-issue-map.md)

| 범위 | GitHub 상태 | 구현·문서 증거와 남은 수용 확인 |
|---|---|---|
| M2-E01 #41 | CLOSED | `cc26e2a` PRD 장 작성 완료. §7.4 결정 상태 대조는 아래 참조. [결정 기록](M2-decision-record.md) |
| M2-01 #42 | CLOSED | 진입 검증 기록 확인. [bulk 보고서](M2-01-clipboard-files-report.md) |
| M2-02 #43 | CLOSED | `f0bb4e7` 기존 Optional 20종 런타임 등록과 테스트 구현. 최종 프로필·역할·플랫폼별 런타임/매니페스트 일치, 누락·중복 0건 및 비대상 제외 재확인. [등록 테스트](../../crates/rete-module/tests/optional_registration.rs) |
| M2-03 #44 | CLOSED | `3926be3` 호스트 모듈 로더, 이주/롤백, assets/services, 보존·공유 데이터와 seed lifecycle 소비 구현. 서명 매니페스트의 형식·키 운용과 실제 검증·실패 경로, 삭제 UX와 모듈별 다운그레이드 정책, 공유 데이터 소비 및 실제 seed dispatch의 통합 결과 확인 필요. [호스트 로더](../../client/src-tauri/src/host/module_loader.rs) · [M2-03 수용 기준](M2-issues.md) |
| M2-04 #45 | CLOSED | 게이트 ②. [계약 추적표](M2-04-capability-contract-traceability.md) |
| M2-05 #46 | CLOSED | 게이트 ⑤. [식별자 검사기](../../scripts/ci/check_identity_single_source.py) |
| M2-06 #47 | CLOSED | `77d0249` 및 부록 E 전면 집행 보고가 있다. 기준 커밋에서 발견한 하네스와 문서의 개명 잔여 53건은 현재 Rete 경로와 테스트 기준으로 전환해 해소했다. wire·persisted·env·도메인·OS·자산은 최종 산출물과 행별 대조한다. [개명 보고서](M2-06-rename-gate-report.md) |
| M2-07 #48 | CLOSED | 게이트 ③. [이주 보고서](M2-07-data-migration-report.md) |
| M2-08 #49 | CLOSED | 게이트 ①. 과거 단계 값·정적 계약 확인. 로컬 매트릭스 19/19, 필수 12/12, 제외 위반 0건과 대조본 거부 확인. 최종 원격 CI와 설치·제거·교체 결과 대기. [매트릭스](../../crates/rete-module/seeds/profile_matrix.json) |
| M2-09 #50 | CLOSED | `2c2abc4` 기반 프로필 고정과 교차 프로필 거부. 실제 릴리스에서 데스크톱·Android·iOS의 `Rete_{version}_{profile}_{target}`, `Rete-update.json`, `rete-update-v1`, 자산 키·업로드·릴리스 노트·`SHA256SUMS.txt` 일치 및 같은 버전/타깃의 프로필별 충돌 0건 확인 필요. 기본판 브랜드 필드 거부와 화이트라벨 브랜드·프로필·채널 바인딩도 재검증한다. [업데이트 테스트](../../.github/scripts/sign-update.test.mjs) · [릴리스 워크플로](../../.github/workflows/release.yml) |
| M2-10 #51 | CLOSED | 게이트 ④. [서명 보고서](M2-10-evidence-report.md) |
| M2-11 #52 | OPEN | 보고서 작성. 최종 증거 및 완료 선언 보류. [수용 기준](M2-issues.md#m2-11-m2-게이트-검증-패키지) |

- **#37 CLOSED.** R3-M5 업데이트 자산명 프로필 ID는 M2-09(#50), M1 출하 0건은 M2-01·M2-08과 연결한다. R3-M8 provenance와 R3-M9 재추정은 §8에 별도 잔여로 기록돼 있다. [결정 기록 §8](M2-decision-record.md)
- **#35 CLOSED.** M1 A안 수락과 프로덕션 승인 서버 후속 상태는 진입 전제 참조. [수락 기록](M1-approval-org-server-decision.md)
- **#33 CLOSED.** W3 기본판 식별자, W4/W14 모바일·웹 base/plan, W4 검사기 승격이 선행됐다. 2026-12-26 P1 조직 우선, P2 토큰 없는 빌드 라이선스, P3 데스크톱 우선, P7 키 분리·제작사 보관, P8 호스팅 발급 보류·로컬 도구/오프라인 배포, P10 T16 보류가 수락됐다. `c61f83e`는 만료 훅·출하 로더·팔레트·브랜드 릴리스 잡을 추가했다. 실제 브랜드별 릴리스 완료 증거는 미확인이다. [M2 기존 이슈 관계](M2-issues.md) · [M4 설계](M4-entitlement-design.md)
- **#39 CLOSED.** Main 소유 비차단 병행 트랙(P13), `8cba641` 중국어 리소스 제거. #38 CLOSED는 M0 Epic, M2 Epic #40은 OPEN이다. [이슈 매핑](M2-issue-map.md)

## 프로필 단계 및 결정

PRD-1 §7의 5개 프로필, `profile_matrix.json`의 최상위 stage, Rust `CURRENT_STAGE = Stage(2)`가 M2로 동기화됐다. 생성 매트릭스 드리프트와 계약 검사는 통과했다. 최종 매니페스트·레지스트리 드리프트와 제품의 공식 선언 시점은 확인이 남았다. §7.4의 M1 임시값 설명은 현재 코드와 차이가 있다. [PRD-1 §7](PRD-1-module-foundation.md) · [생성 매트릭스](../../crates/rete-module/seeds/profile_matrix.json) · [Rust 단계 값](../../crates/rete-module/src/profile.rs) · [결정 기록 §7.4](M2-decision-record.md)

D1–D6 및 M1 D7/#35 수락 기록과 개명 전면 집행 결정을 확인했다. §7.4에서 제품·릴리스 확인이 남은 항목은 프로필별 대상 플랫폼·포맷·설치 범위, 아이콘·설치 문구, 단계 선언 시점, 매니페스트 서명 형식·대상·실패 처리·키 운용, 사용자 데이터 삭제 UX·정책, 모듈별 다운그레이드 처리, 서명 대상 범위, Apple 자격 증명·iOS export/스토어 제출이다. 상표·스토어 확인은 사용자 유예 상태다. [결정 기록](M2-decision-record.md)

## 실행 및 최종 인계

`80272ea`에 기록된 이전 워크트리의 소규모 검사 결과다. 표의 exit 0은 당시 관측값이다. `8143dd4` 대조는 저장소 정적 확인까지 수행했다.

| 실행 명령 | 관측 결과 |
|---|---|
| `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | `FAIL 0 / WARN 0` |
| `python3 docs/prd/check_appendices.py docs/prd` | `PASS`, `fails=0` |
| `python3 crates/rete-module/scripts/generate_profile_matrix.py --check` | PRD-1 오라클 일치, 19셀·게이트 12·유예 7 |
| `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .` | 19셀/19 runner 할당·3 runner·파일럿 계약 통과 |
| `python3 scripts/ci/check_identity_single_source.py --check --root .` | 8개 검사, 실패 0, unexpected 0 |
| `python3 scripts/ci/run_gates.py --list` | 14개 등록, `identity-single-source` 포함 |
| `python3 scripts/ci/check_rename_readiness.py --check --fail-on-remaining` | 변경 전 미허용 53건(6개 파일), 변경 후 0건. 부록 E 미결 0/5. 검사기와 허용 목록은 변경하지 않았다. |

최종 통합 SHA의 인계 시 아래 검사를 대조하고, 같은 SHA의 명령별 종료 코드·출력·CI URL·실행 attempt·산출물 경로를 기록한다. 과거 실패는 동일 테스트의 최종 결과로 대조한다.

1. [M2 공통 명령 묶음](M2-issues.md) 전체. clean checkout에서 `cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs` 성공 확인 후 PRD·부록·`gen_inventory.py --check`, seed/registry/profile 생성 `--check`, 스토어 권한·문자열·기준선 불변·매니페스트 문자열 검사, 단일 출처/개명 음성 테스트를 재실행한다.
2. `python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates`로 14개 게이트를 검증한다. 실제 빌드 및 셀별 패키징 매니페스트를 모은 후 `python3 scripts/ci/run_profile_matrix.py --final --root . --artifacts-root <artifacts> --enforce-gate`와 최종 JSON을 보존한다. [CI 게이트 실행 절차](../ci/CI_GATES.md)
3. `cargo test --workspace`, `cd client && npm test`, `node --test .github/scripts/sign-update.test.mjs`, Android `cd android && ./gradlew testDebugUnitTest -Prete.abis=x86_64`, iOS `cd ios && xcodegen generate && xcodebuild -project Rete.xcodeproj -scheme Rete -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 17' test` 결과를 남긴다. 기능별 실환경 검사는 위 5개 게이트의 조건을 따른다.
4. 승인된 릴리스 CI에서 산출물 번들·패키징 매니페스트·업데이트 목록·체크섬과 Apple 공증/서명/설치 증거를 수집한다. `m2`·게이트 이슈와 §7.4 결정 기록을 최종 대조한 후 M2 완료를 판정한다.

## #52 및 #40 종료에 필요한 증거

PRD-697/704의 GitHub 확인에서 #41–#51은 `CLOSED`, #52와 #40은 `OPEN`이다. #52에는 최종 SHA의 실행 증거와 미해소 결정 목록을 첨부한다. #40은 [§2 체크리스트와 §4 완료 조건](M2-issues.md)에 따라 진입 전제, 5개 게이트, 범위 완료, 결정 대기 0건 및 #52 통과를 함께 확인한다.

- **코디네이터 · 최종 SHA 검증** — 위 공통 명령, CI run URL·attempt·SHA 및 게이트 로그를 수집한다. 19셀 결과와 필수 12셀의 실제 번들·매니페스트 및 제외 위반 0건, 설치·제거·교체 결과, 실환경 계약·이주 결과, 업데이트 매니페스트·체크섬을 같은 SHA에 연결한다.
- **macOS · 승인된 릴리스** — Developer ID Application ID와 `.p12`·암호, 공증용 App Store Connect 키·키 ID·issuer ID 또는 Apple ID·앱 전용 암호·팀 ID가 필요하다. 실제 공증 승인, 앱 서명·Gatekeeper·앱/DMG staple 검증, 깨끗한 Mac 설치·실행 결과와 릴리스 run을 확보한다.
- **iOS · 승인된 릴리스** — Apple 팀 ID, 서명 ID와 `.p12`·암호, 앱·Broadcast 확장 각각의 프로비저닝 프로필과 공통 App Group, 승인된 export 방식이 필요하다. 서명 IPA, 양쪽 서명·프로필 검사, export 로그, 실기기 설치·실행, 릴리스 게시 증거를 확보한다. Apple 스토어 제출 여부와 경로는 제품 결정이다. 자격 증명 이름 및 명령은 [M2-10 §3·§7](M2-10-evidence-report.md)을 따른다.
- **제품·릴리스 결정** — [§7.4](M2-decision-record.md)의 패키징·설치·단계 선언·모듈 서명/데이터 정책·릴리스 서명 범위를 확정한다. Rete로의 개명은 완료했고 상표·스토어 확인은 유예했다. 확인 증거는 제품·법무 소유로 미제출이다.
