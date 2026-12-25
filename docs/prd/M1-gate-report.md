# M1 게이트 검증 보고서

- 작성일: 2026-12-26
- 기준 스냅샷: `4d301a7` (main; M1 profile/M1 enforcement 통합 반영)
- 기준 문서: `docs/prd/PRD-3-policy-entitlement.md` 15장(15.1·15.2)·16장 M1 행, `docs/prd/M0-issues.md` 5장 M1 이관 목록, `docs/prd/M0-issues.md` M0-17 매트릭스 셀·통과 기준, `docs/prd/M0-gate-report.md` 보고 형식
- 이 문서는 M1 게이트 조건(15장 수용 기준 전부 + agent 빌드 검사 0건 + controller 빌드 검사 0건)을 증거와 잔여 공백으로 나눠 기록한 감사 추적 문서다.

## 1. 최종 판정

- 최종 판정: **미통과 (부분 충족)**. 빌드 검사 게이트(agent·controller 데스크톱 6셀)는 통과했고 파일럿 수용 테스트 대부분이 보강됐지만, 아래 3장의 잔여 공백과 #35 결정 제안 미수락 때문에 "15장 수용 기준 전부"를 아직 통과로 선언하지 않는다.
- 빌드 게이트 증거: 최신 main CI 실행 [run 51863684762](https://github.com/acc0mplish/Rete/actions/runs/51863684762)의 `m0-17-final-matrix` 산출물(19셀)에서 **19/19 pass**, `deferred_fail=0`, gate-strength 6/6 pass다. controller·agent 데스크톱 6셀 모두 criterion 4 위반 0건이다(`controller-windows/macos/linux`, `agent-windows/macos/linux` 모두 `pass`).
- 같은 CI 실행은 M1 코드·테스트·게이트 job이 모두 통과했고, 별도 `CI duration budget` job만 Windows/Linux 타이밍 편차로 실패했다(controller-windows streak 3, test-no-mic-windows streak 3, test-no-mic-linux streak 2). 이는 M1 기능 게이트가 아니라 CI 시간 예산 판정이며, 다음 커밋 런에서 재평가한다.
- 로컬 테스트 증거(기준 스냅샷):
  - `cargo test -p airhand-module --tests --locked`: 각 테스트 바이너리 전부 통과(`pilot` 6, `manifest_validation` 26, `policy_bundle` 17, `policy_fixture_corpus` 7, `profile_matrix` 10 포함)
  - `cargo test -p airhand-audit --tests --locked`: 통과(lib 28, corpus 8, fail_closed 6, grant_ledger 10, storage_io 14 등)
  - `cargo test -p airhand-approval --tests --locked`: 통과(remote_channel 17, wire_formats 12, grant_consumption 5, poll_auth 6)
  - `cargo test -p airhand-link --lib --locked`: 286 passed, 0 failed, 1 ignored
  - `cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked`: 271 passed, 0 failed, 21 ignored; `profile-controller` 108 passed; `profile-agent` 51 passed
  - `python3 crates/airhand-module/scripts/test_m0_17_harness.py`: 25 tests OK
  - `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .`: OK
  - `python3 scripts/string_guard.py`, `check_prd_consistency_v5.py`, `check_appendices.py`, `gen_inventory.py --check`: 통과

## 2. 게이트 조건 대조

| ID | 조건 | 판정 | 증거·잔여 |
|---|---|---|---|
| M1-G1 | PRD-3 15장 수용 기준 전부 | 부분 충족 | 15.1·15.2의 빌드 제외·정책 deny·감사 fail-closed·mic lease/occupancy 테스트는 추가됐다. 잔여는 3장 참조: 마이크 데이터그램 rate 상한 매니페스트 선언, standalone terminal 상세 deny 세션 종료, lifecycle hook M1 생산 소비자, #35 결정 수락. |
| M1-G2 | agent 빌드 검사 0건 | **충족** | CI run `51863684762` `m0-17-final-matrix`: agent-windows/macos/linux 모두 `pass`, criterion 4 위반 0. W9 profile feature와 W24 agent frontend/Info.plist·ownership 수정으로 seed 밖 Rust·frontend·permission artifact 제거. |
| M1-G3 | controller 빌드 검사 0건 | **충족** | 같은 산출물: controller-windows/macos/linux 모두 `pass`, criterion 4 위반 0. controller는 host 엔진과 host terminal/mic 코드를 컴파일 제외하고, 프로필별 macOS Info.plist로 host 전용 권한 제거. |
| M1-G4 | 픽스처 기반 검증 명시 | 충족 | 정책·감사·승인은 E-06 코퍼스와 pluggable approval transport 테스트로 검증한다. 실제 조직 서버·등록·감사 수집은 M1 범위 밖이며 #35 결정 제안(`docs/prd/M1-approval-org-server-decision.md`)에 기록. |
| M1-G5 | M1 내용 중 `airhand-core` 추출·controller 크레이트 분리(게이트 열 외 참고) | 미완·미검증 | `airhand-core` 별도 크레이트와 controller 크레이트 분리는 아직 없다. PRD-3 16장 M1 행의 내용이지만 게이트 통과 조건 열에는 없으므로 참고 공백으로 기록한다. |

## 3. 반영된 M1 수정과 잔여 공백

### 반영된 수정

- 프로필 컴파일 제외: `profile-controller`·`profile-agent` feature가 `airhand-link`로 전달되고 full/test 빌드 동작을 유지한다. controller는 host 엔진과 host terminal/mic을 컴파일하지 않고, agent는 headless entry와 seed 밖 모듈 스텁을 사용한다. `client/src-tauri/build.rs`가 프로필별 macOS `Info.plist`를 선택한다.
- terminal: `DesktopGate::forget_paired()`가 terminal을 먼저 종료한다. `remote_terminal=false` 로컬 정책은 상세 단계 `policy_denied`로 거부되고 감사 사유는 `disabled_local`을 유지한다. 정책 즉시 deny 시 shell kill·resume 금지, Application/Extension/view-only 거부 테스트를 추가했다.
- mic: `ExclusiveModuleArbiter`가 호스트 수신 큐 순서 기준 단조 도착 순서를 부여하고 충돌을 `module_busy`로 거부한다. lease 해제 시 큐 오디오를 폐기하며, Extension mic 정책·승인·감사·Exclusive parity와 두 컨트롤러 동시 요청 및 중간 토글 테스트를 추가했다.
- 감사·정책·승인 배선: `airhand-audit`를 client workspace에 추가하고 `HostAuditSink`를 `DesktopGate`의 `EnforcementHub`에 연결했다. `HostM1` seam이 검증된 정책 결정·stale·승인 만료/거부·grant 해제/만료를 `EnforcementSignal`로 전달하고 fail-closed 매핑을 고정한다.
- #35: 플러그형 `ApprovalTransport`와 외부 endpoint를 M1 조직 서버 실체로 두는 결정 제안과 수용 감사를 `docs/prd/M1-approval-org-server-decision.md`에 기록했다. 실제 HTTP/RPC 결합·호스팅·등록 응답 형식은 후속 단계다.

### 잔여 공백(게이트 통과 선언 전 해소 필요)

1. **#35 결정 수락**: 조직 서버 실체를 "설정된 외부 endpoint + M1 fixture transport"로 축소하는 결정 제안에 대한 사용자/제품 수락이 아직 없다. PRD-rest 20장은 미결 상태다.
2. **마이크 데이터그램 rate 상한**: PRD-3 15.2는 "데이터그램 rate 상한을 매니페스트에 선언한다"고 요구하지만 현재 매니페스트 스키마·시드에 해당 필드가 없다. 스키마 errata를 포함한 별도 수정이 필요하다.
3. **standalone terminal 상세 deny 종료**: 상세 단계 `ModuleRefusal(policy_denied)`와 재열기 거부는 구현됐지만, 확립된 standalone terminal 세션을 정책 deny 시 강제 종료하는 경로는 기존 동작 유지로 남아 있다(PRD-2 다이어그램과 차이).
4. **lifecycle hook M1 소비자**: `OnEnable`·`OnDisable`·`OnPolicyDeny`의 생산 dispatch가 아직 없고, M4의 `OnEntitlementExpire` pure dispatch만 존재한다(PRD-1 7장 소비자 표는 M1 첫 소비를 요구).
5. **운영 intake loop**: `HostM1`은 정책 bundle 수신·승인 결과·grant ledger를 받는 host-facing seam까지 배선했다. 실제 정책/승인 피드가 이 seam을 호출하는 운영 loop와 grant ledger 경로 선택은 M1 픽스처 경계 밖으로 남아 있다.
6. **#35 외 M1 참고 항목**: `airhand-core` 추출, controller 크레이트 분리, `agent`/`service` 빌드의 비게이트 세부 검증은 후속 정리 대상이다.

## 4. M2 진행에 대한 영향

- M2 확산 착수 전제는 두 파일럿 통과와 `clipboard.files` bulk 검증이다(PRD-3 15·16장). 현재 M1 게이트는 빌드 검사 0건을 확보했지만 위 잔여 공백과 #35 결정 수락 전에는 통과 선언을 보류한다.
- M2 이슈 분해와 부록 E 사전 점검은 `docs/prd/M2-issues.md`, `docs/prd/M2-issue-map.md`, `docs/prd/M2-preconditions.md`, `scripts/ci/check_rename_readiness.py`에 기록했다. 개명 게이트 자체는 부록 E 미결 결정과 상표·스토어 확인 전까지 수행하지 않는다.
