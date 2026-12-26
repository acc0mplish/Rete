# M1 게이트 검증 보고서

- 작성일: 2026-12-26
- 기준 스냅샷: `cafea74` (main; 기능 스냅샷 `e8d6405`, M1 profile/enforcement, audit, approval, mic/terminal, lifecycle, HostM1 및 M2 precondition 수정 반영)
- 기준 문서: `docs/prd/PRD-3-policy-entitlement.md` 15장(15.1·15.2)·16장 M1 행, `docs/prd/M0-issues.md` 5장 M1 이관 목록, `docs/prd/M0-issues.md` M0-17 매트릭스 셀·통과 기준, `docs/prd/M0-gate-report.md` 보고 형식
- 이 문서는 M1 게이트 조건(15장 수용 기준 전부 + agent 빌드 검사 0건 + controller 빌드 검사 0건)을 증거와 잔여 공백으로 나눠 기록한 감사 추적 문서다.

## 1. 최종 판정

- 최종 판정: **미통과 (부분 충족)**. gate-strength 6셀과 controller 데스크톱 3셀은 criterion 4 위반 0건으로 통과했고, M1 수직 절편·정책/승인·감사·terminal/mic 수정이 반영됐다. 다만 agent 데스크톱 3셀의 잔여 소유권 위반과 #35 결정 제안 미수락 때문에 "15장 수용 기준 전부 + agent 빌드 검사 0건"을 통과로 선언하지 않는다.
- 최신 main CI 실행 [run 51901868017](https://github.com/acc0mplish/Rete/actions/runs/51901868017)는 green이다.
- 같은 실행의 `m0-17-final-matrix` 산출물 요약: `cells=19, pass=16, fail=0, deferred_fail=3, gate_cells=6, gate_pass=6, gate_fail=0`.
  - `full`, `controller`, `test-no-terminal`, `test-no-mic` 및 시드 계산 셀 통과.
  - `controller-windows/macos/linux` criterion 4 위반 0건.
  - `agent-windows/macos/linux`는 각각 `deferred_fail`이며 criterion 4 위반 2건씩 남는다(아래 3장).
- 로컬 검증(기준 스냅샷): `cargo test -p airhand-module --tests --locked`, `cargo test -p airhand-link --lib --locked`(303 passed), `cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked`(305 passed, 21 ignored), `profile-controller`/`profile-agent` check 및 테스트, `python3 crates/airhand-module/scripts/test_m0_17_harness.py`(26 tests), `scripts/ci/test_ci_gates.py`, v5/appendices/inventory/string_guard/identity/rename preflight/store-permissions 모두 통과.

## 2. 게이트 조건 대조

| ID | 조건 | 판정 | 증거·잔여 |
|---|---|---|---|
| M1-G1 | PRD-3 15장 수용 기준 전부 | 부분 충족 | terminal/mic 빌드 제외·정책 deny·감사 fail-closed·mic lease/occupancy·standalone 강제 종료·lifecycle dispatch·rate cap 선언/런타임 강제를 구현·테스트했다. 잔여는 3장의 agent 프로필 소유권, #35 결정 수락, seed hook 선언 부재다. |
| M1-G2 | agent 빌드 검사 0건 | **미충족(부분)** | CI run `51901868017`: agent 3셀 모두 criterion 4 위반 2건. `client/src-tauri/src`·`client/src` 컨테이너가 `core.ui-shell` 소유로 남아 agent seed 밖 모듈로 판정된다. |
| M1-G3 | controller 빌드 검사 0건 | **충족** | CI run `51901868017`: controller-windows/macos/linux 모두 criterion 4 위반 0, verdict pass. host 엔진·terminal/mic 컴파일 제외와 프로필별 macOS Info.plist·headless frontend가 적용됐다. |
| M1-G4 | 픽스처 기반 검증 명시 | 충족 | 정책·감사·승인은 E-06 코퍼스와 pluggable approval transport·fixture ledger로 검증한다. 실제 조직 서버·등록·감사 수집은 M1 범위 밖이며 #35 결정 제안(`docs/prd/M1-approval-org-server-decision.md`)과 `docs/prd/M1-host-intake-boundary.md`에 경계를 기록했다. |
| M1-G5 | M1 내용 중 `airhand-core` 추출·controller 크레이트 분리(게이트 열 외 참고) | 미완·미검증 | `airhand-core` 별도 크레이트와 controller 크레이트 분리는 아직 없다. PRD-3 16장 M1 행의 내용이지만 게이트 통과 조건 열에는 없으므로 참고 공백으로 기록한다. |

## 3. 반영된 M1 수정과 잔여 공백

### 반영된 수정

- **프로필·빌드**: `profile-controller`/`profile-agent` 컴파일 타임 제외, agent headless frontend entry, 프로필별 macOS `Info.base.plist` + `Info.<profile>.plist` dev/릴리스 병합, Tauri wrapper profile 단일 해석·Windows 안전 config 경로화, artifact collector longest-prefix 소유권 수정.
- **terminal**: `remote_terminal=false`를 상세 `policy_denied`로 사유 매핑, `forget_paired` terminal kill, standalone terminal 상세 deny 강제 종료, kill_all 경합 시 terminal별 refusal ID 보존, Application/Extension/view-only 거부 테스트.
- **mic**: receive-order 기반 `ExclusiveModuleArbiter`, `module_busy` 거부, lease 해제 시 큐 오디오 폐기·platform mic 해제 후 lease 반납, Extension parity·두 컨트롤러·중간 토글 테스트, `max_datagram_rate_per_sec`(media.mic=100) 선언 및 controller GCRA 런타임 강제.
- **감사·정책·승인**: `HostAuditSink` 해시체인 저장과 감사 불가 신규 위험 모듈 fail-closed, peer hash prefix·16-byte 광고 session audit ID, `HostM1` 정책/승인/ledger seam, grant 만료·Approved→Pending→Allow·consume_grant Allow 전환·최신/deny 우선순위·정책 stale 미래 판정 반영, persistent grant ledger 경로와 fixture/debug 전용 Tauri intake IPC.
- **lifecycle**: `OnEnable`/`OnDisable`/`OnPolicyDeny` pure dispatch와 host 토글·정책 deny 연결, release `panic=unwind`로 sink panic 격리, privacy settings SAVE 락 해제 후 dispatch.
- **M2 선행**: `client/build-identity.json` 단일 출처, mobile/web resolver·updater plan 메타데이터·심링크/CLI/이미지 검증, identity single-source preflight checker, rename readiness scanner(6866건·미결 5개), M2 이슈/선행 결정 문서.

### 잔여 공백(게이트 통과 전 해소 필요)

1. **agent 프로필 소유권 위반 2건**: CI matrix의 agent 3셀에서 `client/src-tauri/src`와 `client/src` container artifact가 `core.ui-shell` 소유로 남아 excluded_artifact 2건 발생. agent binary/frontend가 실제로 컴파일하는 shell 파일을 agent seed 모듈에 귀속시키거나 headless crate/entry로 분리해야 한다. controller/terminal/mic 파일 제외나 기능 테스트와는 별개다.
2. **#35 결정 수락**: `docs/prd/M1-approval-org-server-decision.md`의 M1 조직 서버 실체 결정 제안(설정된 외부 endpoint + `ApprovalTransport` + fixture, 프로덕션 서버/HTTP binding 보류)에 대한 사용자·제품 수락이 없다. PRD-rest 20장은 미결이다.
3. **lifecycle hook seed 선언 부재**: pure dispatch와 host 연결은 구현됐지만 61종 seed manifest의 `lifecycle_hooks`가 모두 비어 있어 현재 생산 dispatch invocation은 0건이다. 실제 hook 소비가 필요하면 manifest seed 선언과 M1 소비자 계약을 함께 갱신해야 한다.
4. **운영 피드 경계**: `HostM1`은 persistent ledger와 정책/승인/consume/expire API를 제공하고 Tauri intake는 fixture/debug 전용으로 게이트했다. 실제 조직 정책·승인 피드/폴링/배포는 M1 fixture 경계 밖이며, in-process host/service 호출자가 seam을 호출해야 한다.
5. **참고 항목**: `airhand-core` 추출·controller 크레이트 분리(게이트 열 외)는 후속 정리 대상이다.

## 4. M2 진행에 대한 영향

- M2 확산 착수 전제는 두 파일럿 통과와 `clipboard.files` bulk 검증이다(PRD-3 15·16장). M1은 controller·gate-strength 셀과 수직 절편을 확보했으나 agent 소유권 잔여와 #35 결정 수락 전에는 통과 선언을 보류한다.
- M2 이슈 분해·부록 E 사전 점검은 `docs/prd/M2-issues.md`, `docs/prd/M2-issue-map.md`, `docs/prd/M2-preconditions.md`, `scripts/ci/check_rename_readiness.py`에 기록했다. 개명 게이트 자체는 부록 E 미결 결정과 상표·스토어 확인 전까지 수행하지 않는다.
