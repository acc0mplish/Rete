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
- 실제 장치에서 프로세스 중단부터 감사 저장까지의 일괄 검증과 고정 설정 잠금 사유 화면은 남아 있다. 예외 검토와 정책 수집의 합성 결과를 실사용 인증이나 배포 근거로 사용하지 않는다.
- GH-54d는 합성 구성원과 격리된 관리 화면만 다룬다. #55의 권한 부여, #115의 금고 접속, [M2 출시 판정](M2-gate-report.md), M5 진입 조건은 유지한다.
