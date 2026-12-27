# M2 확산 작업 이슈 분해 (2026-12-25)

기준: 정본 `PRD-1-module-foundation.md`·`PRD-2-protocol.md`·`PRD-3-policy-entitlement.md`, `PRD-rest-categories.md`(부록 E·F·18장·20장), `M0-issues.md`·`M0-issue-map.md`·`M0-gate-report.md`, `M1-gate-report.md`·`M1-approval-org-server-decision.md`(A안 수락, 2026-12-26)·`M2-decision-record.md`, `M4-entitlement-design.md`, `scripts/mobile/README.md`, 현재 코드 기준선 `5caab5e`(main, 2026-12-26; `M1-gate-report.md` 최신 CI 스냅샷 `165daa0` 및 문서 결정 반영).
2026-12-27 사용자 지시(`개명 rrgo`, 같은 날 `레거시 유지 필요없음 다바꿔`)로 rename gate를 전면 집행해 모든 활성 식별자는 `rete-*`/`Rete` 단일 이름이며 legacy 예외·별칭·fallback·이중 수용은 없다. 개명 후 값은 부록 E와 `M2-decision-record.md`(2026-12-26 수락, 2026-12-27 전면 집행 상태 갱신)가 원본이며, 집행 상세·검증 상태는 `M2-06-rename-gate-report.md`에 있다. 상표·스토어 확인은 사용자가 아직 고려하지 않아 2026-12-27 사용자 지시로 유예(deferral/waiver)했고 법적 clearance를 뜻하지 않는다. 상태 갱신은 결정·차단 기준이며 코드 이슈는 실제 구현·검증 전까지 완료로 표시하지 않는다.
이 파일은 이슈 분해 문서이며 2026-12-26 GitHub 이슈로 등록했다(Epic #40, 자식 #41–#52). 실제 제목·라벨·생성 순서·링크는 `M2-issue-map.md`에 정리한다.

## 0. M2 범위와 게이트 동결

단계 원본은 PRD-3 16장 M2 행이다. M2는 **확산** 단계이며 M3 정책·감사 확장, M4 상품 브랜딩, M5 신규 모듈, M6 운영을 끌어오지 않는다.

**PRD-3 16장 M2 행 원문 요약 (단일 원본)**

- 내용: 기존 Optional 전부 매니페스트 등록, 리브랜딩(G1; 식별자는 빌드 설정 한 곳에서만 읽는다, 부록 F), 프로필 패키징, 공증 병행
- 게이트(통과 조건): 산출물 검사 0건(controller/agent/테스트 빌드), capability 계약 테스트, 리브랜딩 데이터 마이그레이션 검증, macOS 공증·iOS 서명 완료, 식별자 단일 출처 검사(리브랜딩 전제)

**M2 진입 전제 (PRD-3 15장 마지막 단락·16장 M1 행)**

- 15장: 두 파일럿 terminal·mic가 통과해야 M2 확산을 시작한다. bulk형 1종 `clipboard.files`는 M2 확산 전에 같은 틀로 검증한다.
- 15장: 두 파일럿으로 검증되지 않는 항목은 bulk형 모듈(clipboard), display topology, 카메라, 서버 모듈, 상품 토큰 경로(`ui.branding`)이며 상품 토큰 경로는 M4 게이트가 맡는다. M2 문서와 게이트 보고서는 이 미검증 목록을 유지해 표기한다.
- 16장 M1: 15장 수용 기준 전부 + agent 빌드 검사 0건 + controller 빌드 검사 0건. `docs/prd/M1-gate-report.md`(2026-12-26, 최신 CI 스냅샷 `165daa0`, run `51929584049` green)의 최종 판정은 **M1 완료**다: 게이트 조건 충족 + #35 A안 수락 + lifecycle hook seed 결정 A 수락. M1 이관 이슈 #32·#34·#36은 닫혔고 #35는 `docs/prd/M1-approval-org-server-decision.md` A안(설정된 외부 endpoint + `ApprovalTransport` + fixture, 프로덕션 서버·HTTP binding은 M1 범위 밖 별도 후속)으로 scope가 수락됐다(PRD-rest 20장 갱신; GitHub 이슈 상태는 이 문서가 수정하지 않음). lifecycle hook은 M1 dispatch·host 배선으로 M1을 충족하고 61종 seed `lifecycle_hooks`는 결정에 따라 빈 목록이며 실제 seed 선언은 handler가 존재하는 M2-03 입력이다(현재 프로덕션 dispatch invocation은 0건). M2-01의 `clipboard.files` 검증 보고서(`M2-01-clipboard-files-report.md`, 2026-12-26, M2-01 완료)와 M2-E01의 PRD-rest 12·13·14·17·19장·결정 추적표(`M2-decision-record.md` §7)가 2026-12-27 작성됐다. 남은 M2 진입·완료 차단은 사용자 결정 대기 값(패키징 대상 플랫폼·포맷, 프로필 단계 M2 선언 시점, 매니페스트 서명 형식·키 운용, 데이터 삭제 UX·다운그레이드 처리, 서명 대상 범위), 상표·스토어 확인 증거, 외부 Apple 자격 증명이다.
- M0-issue-map 지연·연기 추적의 `출하 0건 게이트(M1)` 전용 이슈는 미배정으로 남고, `업데이트 자산명 프로필 ID(M2)` 항목은 M2-09(#50)가 소유한다. 이 문서는 전자의 M2 게이트 집행을 M2-01(#42)·M2-08(#49)로 배정한다.

**범위 분리**

| 구분 | M2에서 다룸 | M2 밖 |
|---|---|---|
| 매니페스트·런타임 | 기존 Optional 20종 실등록 완성, M2 소비자 필드(서명 매니페스트, 설정·데이터 마이그레이션, assets/services, data_retention, shared_data의 M2 소비자) | 신규 진입표 M3+ 모듈 실값(M3–M6), `ui.branding` 상품 토큰·테마(M4) |
| 리브랜딩 | 빌드 설정 단일 출처, 개명 게이트 집행, 데이터 마이그레이션 검증 | upstream 병합(G1), 중국어 제거 자체(#39 병행 트랙), 로케일 모듈 분리(#39 완료 후) |
| 패키징·릴리스 | 프로필 패키징, 산출물 검사 0건, 업데이트 자산 프로필 ID, macOS 공증·iOS 서명 | 화이트라벨 빌드·브랜드별 릴리스 잡·고객사 키 보관(M4), 가격·판매 단위(N5) |
| 정책·감사 | 기존 M1 수직 절편 위에서 capability 계약·확산 검증 | 정책 합성표·break-glass·감사 수집 `audit.collect`(M3) |
| CI·문자열 | 릴리스 파이프라인, 식별자 단일 출처 검사, 업데이트 자산명 검사 | 중국어 제거(#39), SBOM·상시 CI 기존 게이트 유지 |

**크기·게이트 표기.** M0-issues와 같은 S(0.5일 이하)/M(1–3일)/L(4–8일) 척도를 쓰되 외부 자격 증명·사용자 결정 대기는 일수에 넣지 않는다. 게이트 필드는 M2 게이트 직결 항목에 `게이트`, 나머지에 `범위완료`를 쓴다. 대기 항목은 각 이슈의 `사용자 결정 대기`와 `M2-issue-map.md` 결정 표에 명시한다.

## 1. 이슈 목록 (묶음 순서이며 GitHub 생성 순서는 3장 위상 순서를 따른다)

### M2-E01. M2 선행 errata: 미작성 PRD 장·결정 기록·게이트 정합

- 상태: M2 문서 범위 완료(2026-12-27): PRD-rest 12·13·14·17·19장 작성, 결정 추적표(`M2-decision-record.md` §7) 작성, M2 게이트·전제·기존 이슈 경계 정합, 프로필 단계 동기화 규칙(PRD-rest 13장) 반영. `M2-decision-record.md`·부록 E/20장/PRD-1/PRD-3 결정 반영은 2026-12-26 완료. **사용자 결정 대기 값(패키징 대상·프로필 단계 M2 선언 시점·매니페스트 서명 형식·키 운용 등)은 값 없이 §7에 유지.**
- 근거: PRD-rest "큰 범주"(착수 당시 12장 제품·패키징, 13장 빌드·CI, 14장 초기 모듈 카탈로그, 17장 테스트 전략, 19장 수용 기준이 모두 "해당 단계에서 작성" 상태였음), PRD-3 16장 M1·M2 행, PRD-1 0장 1항 개명 게이트, PRD-rest 부록 E·F·18장·20장, M0-issues 7장·#37, `docs/prd/M1-gate-report.md`(판정: M1 완료, 2026-12-26), `docs/prd/M1-approval-org-server-decision.md`(A안 수락), `docs/prd/M2-decision-record.md`(2026-12-26 수락 결정).
- 작업:
  - PRD-rest 12장(제품·패키징), 13장(빌드·CI), 17장(테스트 전략), 19장(수용 기준)을 M2에 필요한 최소 내용으로 작성한다. 14장은 PRD-1 7장 61종 표를 원본으로 가리키는 절로 정리한다. 12장은 프로필별 패키징 대상 플랫폼·포맷·설치/제거·프로필 교체, 13장은 릴리스 파이프라인·프로필 빌드·서명/공증 단계, 17장은 계약·산출물·마이그레이션 테스트 전략, 19장은 M2 수용 기준을 담되 PRD-1/2/3 원문을 복제하지 않고 참조한다.
  - 부록 E·F·20장의 M2 관련 항목은 2026-12-26 `M2-decision-record.md`에 수락 결정으로 기록했다(선택·근거·영향·소유자·상태 포함). PRD-rest 20장 M2 관련 항목(웹 콘솔 Controller Web 표기 미확인 항목 → 61종 표 유지·M2-04 검증, 화이트라벨 지원 플랫폼 범위 → 데스크톱 우선·모바일 후속)과 #35 A안 수락을 구분해 반영했다. 아직 수락되지 않은 항목(매니페스트 서명 필드·키 운용, 상표·스토어 확인, 외부 Apple 자격 증명 등)은 값 창작 없이 대기로 남긴다.
  - PRD-3 16장 M2 게이트와 이 문서 4장 체크리스트, M1 진입 전제(`M1-gate-report.md` M1 완료 판정·#35 수락·M1 lifecycle 결정 A·출하 0건 게이트), #37 R3-M5의 M2 항목, #39 병행 트랙의 소유·연결을 1:1로 맞춘다. `M1-gate-report.md` 2026-12-26 판정은 M1 완료이며, M2 진입 전제의 `clipboard.files` 검증 보고서와 PRD-rest 12·13·17·19장은 2026-12-27 기준 작성·완료됐고 상표·스토어 확인·사용자 결정 값은 별도 표기한다.
  - 프로필 단계표 현재 단계(M1)를 M2 릴리스 게이트에서 M2로 갱신하는 시점·산출물(`profile_matrix.json` stage, `CURRENT_STAGE`) 동기화 규칙을 문서화한다.
  - 매니페스트 서명 배포 필드가 PRD-1 7장 소비자 없는 필드 표에 "스키마 필드 없음"으로 남아 있으므로 M2-03이 제안할 필드 형식과 검증 실패 처리를 PRD-1 errata로 동결할 범위를 적는다.
- 사용자 결정 대기: PRD-rest 12·13·14·17·19장 M2 범위 내용(작성 완료, 미확정 값 분리), 프로필 단계 M2 선언 시점, 매니페스트 서명 필드 형식·키 운용. 2026-12-26 수락 완료: 부록 E·F·20장 M2 결정(웹 콘솔 Controller Web 정책 포함), 화이트라벨 지원 플랫폼 범위, M1 #35 scope(A안) — `M2-decision-record.md`; 미수락·대기 항목은 같은 문서 §7.4에 값 없이 정리한다.
- 수용 기준:
  - [x] PRD-rest 12·13·14·17·19장이 실재하고 M2 범위·게이트·전제가 PRD-3 16장과 모순되지 않음(v5 FAIL 0 / WARN 0, appendices PASS)
  - [x] 결정 기록표(`M2-decision-record.md` §7)가 부록 E·F·20장의 M2 관련 항목 전부(웹 콘솔 Controller Web 정책, 화이트라벨 지원 플랫폼 범위 포함)를 나열하고, 수락된 값은 사용자 지시와 일치하며 미수락 항목은 값 창작 0건이고, 각 M2 이슈의 `사용자 결정 대기`와 일치함
  - [x] M2 게이트 5항목과 M2 진입 전제(파일럿 통과, clipboard.files 검증, `M1-gate-report.md` M1 완료·#35 A안 수락·M1 게이트 완료 확인)가 각각 담당 이슈로 추적됨
  - [x] 기존 이슈 #33·#35·#37·#39의 소유 경계가 기록되고, #37 M2 항목(M2-09) 및 #39 비차단 관계가 명시됨(#37 R3-M8·R3-M9 잔여 상태는 `M2-decision-record.md` §8·6장)
  - [x] 프로필 단계 M1→M2 갱신 규칙과 저장소 반영 산출물이 명시됨(PRD-rest 13장)
- 의존: 없음(문서 선행). 결정 기록 완료는 사용자 입력 의존. 크기: M. 게이트: 범위완료(errata). PR 1–2개: 가능(문서 PR, 필요 시 결정 기록 후속 PR).
- 기존 이슈 관계: #37(M0-R3 errata 추적; M2 관련 항목을 이 문서로 연결, 이슈 자체는 닫지 않음; R3-M5 소유자 M2-09(#50)), #35(M1 blocker, A안 수락 2026-12-26 `M1-approval-org-server-decision.md`·`M2-decision-record.md`; 이 문서는 GitHub 이슈 상태를 변경하지 않음), #33(M4 미결 결정과 겹치는 항목은 M2-05·M2-06·M2-09에서 조정; 판매·플랫폼 결정 수락), #39(별도 트랙, 소유자 Main, M2 비차단), #38(M0 Epic은 M0 인덱스 전용).
- 검증 명령·증거: `python3 docs/prd/check_prd_consistency_v5.py docs/prd`(FAIL 0 / WARN 0), `python3 docs/prd/check_appendices.py docs/prd`(PASS), `python3 docs/prd/gen_inventory.py --check`(clean checkout: `cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs` 선행, 2장 참조), `python3 scripts/string_guard.py`; PR diff에서 결정표·게이트 대응표 리뷰.

### M2-01. M2 확산 전제 검증: M1 게이트 완료 확인과 clipboard.files bulk 검증

- 상태: 완료(2026-12-26, main `648d2d3`, CI run `51949662577` success: 14/14 gates, profile matrix 19/19; GitHub #42 closed). 검증 보고서는 `docs/prd/M2-01-clipboard-files-report.md`, `clipboard.files` host 정책·승인·감사 경로와 bulk 파일럿 테스트가 반영됐다. M1 lifecycle pure dispatch·host 연결은 결정 A로 M1 충분이며 61종 seed `lifecycle_hooks`는 빈 목록(프로덕션 invocation 0건)으로 남아 실제 seed 선언은 M2-03 입력이다.
- 근거: PRD-3 15장 마지막 단락("두 파일럿이 통과해야 M2 확산을 시작한다", "bulk형 1종(clipboard.files)은 M2 확산 전에 같은 틀로 검증한다", 미검증 목록), PRD-3 16장 M1 행 게이트, `docs/prd/M1-gate-report.md`(판정: M1 완료, 2026-12-26, 최신 CI 스냅샷 `165daa0`), `docs/prd/M1-approval-org-server-decision.md`(A안 수락), `docs/prd/M2-decision-record.md`(D7·P9 등), PRD-rest 20장, PRD-1 7장 `lifecycle_hooks`, `crates/rete-module/src/lifecycle.rs`, `client/src-tauri/src/host/lifecycle.rs`, M1 이관 이슈 #32·#34·#36(닫힘)·#35(A안 scope 수락), M0-17·M0-20 하네스.
- 작업:
  - `docs/prd/M1-gate-report.md`(2026-12-26)의 최종 판정을 선행 기준선으로 인용한다: M1 완료(PRD-3 15장 수용 기준 전부 + agent/controller 빌드 검사 0건 + #35 A안 수락 + lifecycle hook seed 결정 A 수락), 최신 CI run `51929584049` 스냅샷 `165daa0` green. 이미 해소된 gate-strength 6셀·controller 3셀·agent 3셀 0건, rate cap 선언/런타임 강제, standalone terminal 강제 종료, lifecycle pure dispatch·host 연결, HostM1 ledger/intake, 정책·감사·승인 seam은 M1-gate-report 해소 증거를 인용한다. #35 수락은 `docs/prd/M1-approval-org-server-decision.md` A안(설정된 외부 endpoint + `ApprovalTransport` + fixture; 프로덕션 서버·HTTP binding은 M1 범위 밖 별도 후속, 프로덕션 서버 구현 주장 아님)이며 PRD-rest 20장·appendix E 결정 행은 2026-12-26 갱신됐다. M2-01은 남은 M2 확산 전제인 `clipboard.files` 검증 보고서와 미검증 목록 매핑을 완료해야 한다.
  - **M1 lifecycle hook seed 선언 결정 기록**: PRD-1 7장은 `lifecycle_hooks` M1 소비자(`OnEnable`·`OnDisable`·`OnPolicyDeny`)를 M1에 배정하고, pure dispatch(`crates/rete-module/src/lifecycle.rs`)와 host 연결(`client/src-tauri/src/host/lifecycle.rs`: 모듈 토글·정책 deny 경로, sink panic 격리)이 존재한다. 2026-12-26 결정 A(`M2-decision-record.md` D7)는 이 배선으로 M1을 충족하고 61종 seed manifest의 `lifecycle_hooks` 빈 목록을 M1 결정에 따른 상태로 수락했다(현재 프로덕션 dispatch invocation은 0건). 실제 seed 선언·프로덕션 invocation 통합은 handler가 존재하는 M2-03 입력이다.
  - `clipboard.files`를 terminal·mic와 같은 파일럿 프레임으로 검증한다: 매니페스트 등록, feature/세션 모드 게이트, capability 광고와 비활성 비트, blind 요청 거부 의미론, 정책·승인·감사 수직 절편, bulk 파일 전송 경로, 테스트 빌드/산출물 검사에서 제외 항목 부재와 공유 의존성 잔존 구분. 테스트 빌드 이름·제외 단위를 새로 만들지 여부는 M0-17 하네스 정의와 같은 형식으로 이슈 산출물에 결정한다.
  - 15장의 미검증 목록(bulk형 clipboard, display topology, 카메라, 서버 모듈, `ui.branding` 상품 토큰 경로)을 검증 보고서에 남기고, 각 항목이 M2-04·M2-08·M4 중 어디서 다뤄지는지 적는다.
  - 프런트엔드 chunk·module route 경계가 있는 `clipboard.files`는 M0-25 계약과 함께 검사한다.
- 수용 기준:
  - [x] `M1-gate-report.md` 2026-12-26 M1 완료 판정과 근거(15장 terminal·mic 수용 기준 전부, agent/controller 빌드 검사 0건, CI run `51929584049`·`165daa0`, #35 A안 수락, lifecycle 결정 A)가 인용되고, M2 진입 전제 잔여(위 항목)가 차단 사유로 명시됨
  - [x] M1 lifecycle hook seed 선언 결정 A(pure dispatch·host 연결로 M1 충족, 61종 seed `lifecycle_hooks` 빈 목록으로 프로덕션 invocation 0건, 실제 seed 선언은 M2-03 입력)가 M1-gate-report와 M2-03 입력에 기록됨
  - [x] `clipboard.files`가 같은 프레임의 항목 전부(등록·게이트·광고·거부·정책/승인/감사·bulk 경로·산출물)에서 통과하고, 제외/공유 구분이 테스트 빌드 검사에 반영됨
  - [x] terminal·mic 파일럿의 기존 수용 기준과 6개 테스트 빌드 셀이 회귀 없음
  - [x] 15장 미검증 목록이 보고서에 남고 M2/M4 담당 이슈가 매핑됨
- 의존: M1 #32·#34·#36(완료), #35(A안 scope 수락 2026-12-26), M0-17, M0-20. 크기: M. 게이트: **게이트**(M2 진입 전제). PR 1–2개: 가능(검증 보고서 + clipboard.files 프레임/테스트).
- 기존 이슈 관계: #35(M1 scope 수락 2026-12-26; 프로덕션 승인 서버는 별도 후속), #32·#34·#36(M1 입력), #33(M4 `ui.branding` 상품 토큰 경로는 M4 게이트 담당, 이 이슈는 미검증 목록 기록만), #37(R3-M5의 M1 출하 0건 게이트 미배정을 이슈·게이트 보고서에 명시, M2 자산명 항목 소유자 M2-09(#50)), #39(별도 트랙, 소유자 Main, M2 비차단·무관).
- 검증 명령·증거: M1 수용 기준 테스트 명령과 CI run 링크, `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .`, `python3 scripts/ci/run_matrix_cell.py --cell test-no-terminal-windows --out-dir ci-artifacts/cells/test-no-terminal-windows` 등 파일럿 셀 실행, `cargo test --workspace`, `cd client && npm test`; 검증 보고서.

### M2-02. 기존 Optional 전부 런타임·매니페스트 등록 완성

- 상태: 미착수. **차단: M2-01 완료(2026-12-26)로 해소, M1 게이트·#35 결정 수락(2026-12-26), M2-E01 문서 범위 완료(2026-12-27); 착수 가능.** Controller Web 정책 결정 P9(61종 표 유지·M2-04 검증)로 사용자 결정 대기 해소.
- 근거: PRD-3 16장 M2 내용 "기존 Optional 전부 매니페스트 등록", PRD-1 4장 completeness, PRD-1 7장 61종 표·매니페스트 필드·프로필 시드, PRD-1 5장 레지스트리·동적 등록 금지, PRD-1 3장 P3(판정은 레지스트리 주입), PRD-2 8장 광고, M0-20 파일럿 범위, `docs/prd/M2-decision-record.md`(P9).
- 작업:
  - 분모는 PRD-1 7장 61종 표의 **기존 Optional 20종**이다: `media.audio`, `media.mic`, `media.camera`, `input.gamepad`, `display.virtual`, `display.privacy`, `display.extension`, `app.remote`, `session.annotation`, `clipboard.text-image`, `clipboard.files`, `terminal`, `session.view-only`, `session.device-action`, `session.host-mute`, `session.direct`, `console.web`, `console.tv`, `devices.address-book`, `system.update`. 신규 진입표(M3+)의 `files.manager`, `automation.cli`, `automation.mcp`, `net.port-forward`, `session.recording`, `ops.wall`, `ops.power`, `agent.headless`, `ui.branding`은 제외한다(`ui.branding`은 M4).
  - 각 모듈에 대해 매니페스트 시드(M0-04)와 생성 바인딩(M0-03)을 전제로, 런타임 모듈 관리자 등록, 프로필 feature 게이트(M0-17), 런타임 활성/비활성 토글의 기존 config 키 매핑, snapshot 고정, capability 광고 상태(컴파일 포함·토글·정책), 의존 폐쇄, 세션 모드 게이트, 프런트엔드 lazy route/UI surface(해당 시), 권한·스토어 선언, 활성화/비활성화 감사 이벤트 연결을 채운다. 동적 등록·리플렉션은 쓰지 않는다.
  - 항목별 적용 여부를 역할·플랫폼 근거와 함께 표로 남기고, 해당 없는 항목은 N/A 사유를 적는다. 20종 전부를 대상으로 한 누락 검사(양방향 차집합·중복 0건)를 기존 검사기에 추가하고, 등록 항목 하나를 제거하면 실패하는 음성 테스트를 둔다.
  - 기존 19셀 프로필 매트릭스·테스트 빌드·`role_code_paths` 실재·completeness·문자열 가드와 충돌하지 않게 한다.
- 사용자 결정 대기: 없음(결정 P9: 웹 콘솔 Controller Web 미확인 항목은 PRD-1 7장 61종 표를 유지하고 M2-04에서 검증; M2-02는 표 변경 없이 등록을 완성하고 M2-04 검증 결과를 기다린다).
- 수용 기준:
  - [ ] 기존 Optional 20종 × 등록 항목(매니페스트, 생성 바인딩, 프로필 게이트, 런타임 토글, snapshot, capability 광고, 의존 폐쇄, 세션 모드, UI surface 해당 여부, 권한, 감사) 표에서 누락 0건·중복 0건, N/A는 근거 기재
  - [ ] 각 기존 Optional을 로컬/정책으로 끄면 광고 비트가 0이 되고 판정·거부 사유가 PRD-1 6장·PRD-2 8장 의미론과 일치하며, 활성/비활성 감사 이벤트가 M1 감사 저장소로 기록됨
  - [ ] 프로필 19셀 계약·테스트 빌드 6셀·completeness·매니페스트 드리프트 검사가 기존 기대와 일치하고, M2 단계 전 신규 모듈이 시드에 새로 들어오지 않음
  - [ ] 등록 facet을 하나 제거한 변형에서 누락 검사가 실패함
  - [ ] 웹 콘솔 Controller Web 표기 미확인 항목은 PRD-1 7장 61종 표 변경 없이 M2-04 검증으로 인계됨(결정 P9, `M2-decision-record.md`)
- 의존: M2-01, M2-E01(범위·분모 기록), M0-03, M0-04, M0-17, M0-20, M0-25; M1 #32·#34·#36(완료). 크기: L(모듈군별 2–3 PR로 분할, 예: 데스크톱 host계, controller/local계, mobile/web-local계). 게이트: 범위완료(M2-04·M2-08의 입력).
- 기존 이슈 관계: #33(M4 `ui.branding`은 기존 Optional 20종 밖, M4), #35(M1 먼저), #37(R3-M1 음성 픽스처 잔여와 검증 형식 조정 가능), #39(문자열·로케일 비차단).
- 검증 명령·증거: `cargo test --workspace`, `cargo test -p rete-module`, `cd client && npm test`, `python3 crates/rete-module/scripts/generate_seed_manifests.py --check`, `python3 crates/rete-module/scripts/generate_registry_bindings.py --check`, `python3 crates/rete-module/scripts/generate_profile_matrix.py --check`, `python3 docs/prd/gen_inventory.py --check`(clean checkout: `cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs` 선행, 2장 참조), 확장한 누락 검사 명령과 음성 테스트 출력, 20종 표.

### M2-03. M2 소비자 필드 구현: 서명 매니페스트·설정/데이터 마이그레이션·assets/services·data_retention(+ shared_data M2 소비자)

- 상태: 미착수(부분 반영: M1 lifecycle pure dispatch·host 연결 존재; 결정 A로 M1 lifecycle 충분, seed hook 선언·프로덕션 invocation 통합은 M2-03 잔여). **부분 차단: 매니페스트 서명 필드 형식 errata 및 서명 키 운용 결정 필요**
- 근거: PRD-1 7장 소비자 없는 필드 단계 배정 표(`settings_version`, `data_version`, `migration`, `assets`, `services`, `data_retention`, 매니페스트 서명 배포·검증 실패의 첫 소비 단계가 M2; `shared_data`는 M1 `core.identity` 페어링과 M2 `devices.address-book`·`core.controller` 소비), PRD-1 7장 "매니페스트 서명 배포"·"설정 스키마 없는 모듈"·"제거 폐쇄"·"모듈 비활성화는 데이터를 지우지 않는다"·"설정/데이터 마이그레이션/롤백" 규칙, PRD-1 4장·7장 `lifecycle_hooks`, PRD-3 16장 M2 "프로필 패키징", `docs/prd/M1-gate-report.md`(M1 완료, 2026-12-26), `docs/prd/M2-decision-record.md`(D7), 현재 코드(`crates/rete-module/src/lifecycle.rs` M1 pure dispatch, `client/src-tauri/src/host/lifecycle.rs` host 연결, `crates/rete-module/src/entitlement/hooks.rs` M4 `OnEntitlementExpire` dispatch; 61종 seed `lifecycle_hooks`는 빈 목록, 프로덕션 invocation 0건).
- 작업:
  - **매니페스트 서명 배포**: 릴리스 서명 키로 매니페스트를 서명하고, 검증 실패 시 해당 매니페스트를 적용하지 않으며 `temporarily_unavailable`로 표시하고 감사에 남긴다. 스키마 필드가 아직 없으므로 필드 형식·서명 대상·검증 실패 처리를 PRD-1 errata 제안으로 동결한 뒤 구현한다(M2-E01과 연결).
  - **설정·데이터 마이그레이션**: `settings_version`/`data_version`/`migration`(ManifestMigrationRef 경로 포함)을 모듈 로더에서 실행한다. `settings_version`/`data_version`이 오르면 마이그레이션 경로가 필수이고, 실패 시 이전 데이터로 롤백하고 모듈을 `temporarily_unavailable`로 두며 감사에 남긴다. 비활성 모듈의 데이터도 마이그레이션 대상이다. 다운그레이드 시 데이터 처리(읽기 전용 또는 백업 후 초기화)를 선언·집행한다.
  - **자산·서비스 수명주기**: `assets`(Driver/Helper/Installer)와 `services`(Accessibility/Foreground/Broadcast/SystemService)의 설치·제거 수명주기를 설치 프로그램·모듈 로더에 연결한다. 프로필 교체 시 잔존 자산 제거는 설치 프로그램 책임(PRD-1 7장)이며 M2-08 패키징과 공동 검증한다.
  - **데이터 보존**: `data_retention`은 61종 시드 기본값 `KeepOnDisable`을 소비한다. 모듈 비활성화는 데이터를 지우지 않고, 삭제는 `data_retention` 정책과 사용자 명시 동작으로만 한다. 사용자 삭제 경로와 테스트를 만든다.
  - **공유 데이터**: PRD-1 7장 배정표에서 `shared_data`는 M1(`core.identity` 페어링)이 첫 소비이고 M2는 `devices.address-book`(주소록)·`core.controller`(레이아웃) 소비자다. M2-03은 M2 소비자 부분의 소유·버전·마이그레이션을 구현하고 M1 페어링 경계를 넘지 않는다.
  - **M1 lifecycle hook seed 선언·프로덕션 invocation**: PRD-1 7장 `lifecycle_hooks`의 M1 소비자(`OnEnable`·`OnDisable`·`OnPolicyDeny`) pure dispatch(`rete_module::lifecycle`)와 host 연결(`client/src-tauri/src/host/lifecycle.rs`의 `LifecycleDispatcher`: 모듈 활성/비활성·정책 deny 경로, sink panic 격리)은 이미 존재하고, 2026-12-26 결정 A(`M2-decision-record.md` D7)는 이 배선으로 M1을 충족한다고 수락했다. 남은 M2-03 작업은 61종 seed manifest의 `lifecycle_hooks` 선언을 실제 소비 handler가 존재하는 모듈에 맞게 채우고(현재 전부 빈 목록, 프로덕션 invocation 0건), seed·생성 바인딩·manifest 드리프트 검사를 갱신하며, 프로덕션 dispatch invocation이 모듈 활성/비활성·정책 deny·프로필 교체 경로에서 발생하는지 통합 테스트로 고정하는 것이다. M4 `OnEntitlementExpire` dispatch는 회귀 없이 유지한다.
- 사용자 결정 대기: 매니페스트 서명 필드 형식·서명 키 소유/보관(릴리스 서명 키), 사용자 데이터 삭제 UX 문구·정책의 제품 결정이 필요한 부분, 다운그레이드 시 읽기 전용/백업 초기화 중 선택이 필요한 모듈. lifecycle hook seed 선언은 결정 A로 수락되어 M2-03 구현 입력이다. 값은 `M2-decision-record.md` §7.4에 비워 두며 임시 기준만 기록한다.
- 수용 기준:
  - [ ] PRD-1 7장 소비자 없는 필드 표에서 첫 소비 단계가 M2인 4개 묶음(`settings_version`/`data_version`/`migration`, `assets`/`services`, `data_retention`, 매니페스트 서명 배포·검증 실패)과 M1/M2 공유 필드 `shared_data`의 M2 소비자(주소록·레이아웃)에 각각 구현·테스트가 있음
  - [ ] 서명 매니페스트는 정상 서명 적용, 변조/서명 불일치 시 미적용 + `temporarily_unavailable` 표시 + 감사 기록을 테스트로 고정
  - [ ] 마이그레이션 성공·실패 롤백·비활성 모듈 데이터 이주·다운그레이드 처리가 픽스처 테스트로 통과하고, 실패 시 이전 데이터 보존이 확인됨
  - [ ] 프로필 교체 시 이전 프로필의 잔존 자산·서비스 제거가 테스트로 확인됨(M2-08 패키징과 공동 증거)
  - [ ] `data_retention`과 `shared_data`의 M2 소비자(주소록·레이아웃)가 시드 값과 어긋나지 않고, 모듈 비활성화만으로 데이터가 삭제되지 않음
  - [ ] `lifecycle_hooks` M1 소비자(`OnEnable`·`OnDisable`·`OnPolicyDeny`)의 seed 선언이 실제 handler가 존재하는 모듈에 대해 채워져 프로덕션 dispatch invocation이 발생하고(결정 A 기준선은 61종 모두 빈 목록·invocation 0건), 모듈 활성/비활성·정책 deny·프로필 교체 경로 통합 테스트로 고정되며, M4 `OnEntitlementExpire` dispatch가 회귀 없음
- 의존: M2-E01(서명 필드·키 운용 errata), M2-02(런타임 등록), M0-02, M0-04, M0-07, M0-08, M0-17, M1 #34(감사 저장). 크기: L(3묶음 2–3 PR 분할: 서명+마이그레이션, 자산/서비스, 데이터 보존+공유 데이터). 게이트: 범위완료(M2-07·M2-08·M2-11 입력).
- 기존 이슈 관계: #33(M4 화이트라벨 빌드의 `ui.branding`·브랜드 업데이트 키와 매니페스트 서명은 별개 계층, 키·스키마 혼동 금지; P2/P7 결정 수락), #35(M1 원격 승인 A안 수락, `temporarily_unavailable`/감사 기록 연동 시 조정; 프로덕션 서버는 별도 후속), #37(R3-M8 정책 입력 provenance는 이 이슈 범위 밖), #39(무관).
- 검증 명령·증거: `cargo test --workspace`, 모듈 로더·마이그레이션·서명 매니페스트·프로필 교체·lifecycle hook 통합 테스트 출력, `python3 crates/rete-module/scripts/generate_seed_manifests.py --check`, `python3 crates/rete-module/scripts/generate_registry_bindings.py --check`, `python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates`, `python3 docs/prd/check_appendices.py docs/prd`, 테스트 픽스처와 결과 보고서.

### M2-04. capability 계약 테스트 확장 (M2 게이트)

- 상태: 미착수. **차단: M2-02 선행(M2-01 완료 2026-12-26).** #35 A안 수락으로 M1 원격 승인 경계는 확정됐으며(픽스처 기반, 프로덕션 서버 없음), Controller Web 검증 항목(P9)은 이 이슈의 실행 항목이다.
- 근거: PRD-3 16장 M2 게이트 "capability 계약 테스트", PRD-2 8장(호환 정책·매트릭스 "매트릭스의 각 셀은 계약 테스트 1개 이상으로 고정", 광고, 단독 모듈 세션 협상, 거부 사유 정보량, 모듈 하위 세션·envelope, SessionMode × 모듈 허용 매트릭스), PRD-1 6장 5계층 판정, M0-13·M0-14·M0-15·M0-16, `docs/prd/M2-decision-record.md`(D35, P9).
- 작업:
  - M0-13~M0-16의 생성·코덱·상태기계 테스트 위에, M2에서 실등록된 **기존 Optional 20종**을 대상으로 실제 세션 경로의 capability 계약을 고정한다.
  - 호환 매트릭스 전 셀: SESSION 1 구버전/구버전, 구버전/신버전 명시 거부 + 업그레이드 안내, 신버전/구버전 명시 거부, 신버전/신버전 capability 협상·모듈별 판정.
  - 광고 계약: 프로필/역할/플랫폼 필터, 컴파일 포함·런타임 토글·정책 비활성화 시 비트 0, `ui.branding`·비광고·tombstone 제외, `advertise_priority` 예산 초과 시 누락 순서, 64모듈/4KiB 상한, `CapabilityUpdate` 후 광고 일치.
  - 모듈 요청·거부 계약: `peer_unsupported`, `policy_denied`, `approval_required`/Pending, read_only·time_limited 제약, `dependency_unavailable`, `session_mode_forbidden`, `module_busy`, `temporarily_unavailable`; Desktop에서 코어 세션 유지; 단독 모듈 세션 coarse/상세 거부와 정보량 제한 상대의 거부 사유 뭉개기(PRD-2 8장).
  - SessionMode × 모듈 허용 매트릭스(PRD-2 8장), view-only 강등 직후 모듈 요청 거부, `clipboard.files` bulk 경로(M2-01), 테스트 빌드에서 제외 모듈 미광고·공유 의존성 잔존, 합성 envelope 테스트 모듈 60000–60002(M0/M1 게이트) 재확인.
  - 계약 테스트 추적표: 각 테스트를 PRD-2 8장 절·모듈·프로필/역할/플랫폼·판정 입력에 매핑해 보고서 형태로 남긴다. 출하 61종 매니페스트에 합성 테스트 모듈을 넣지 않는다.
  - 웹 콘솔의 Controller Web 표기 미확인 항목(PRD-rest 20장)은 결정 P9에 따라 PRD-1 7장 61종 표를 유지한 채 이 이슈에서 실제 동작을 검증하고, 결과를 M2-E01 결정 기록에 남긴다(검증 전 표 변경 금지).
- 수용 기준:
  - [ ] 호환 매트릭스 전 셀에 계약 테스트가 1개 이상 있고 통과함(건너뜀 0건)
  - [ ] 기존 Optional 20종의 광고·비활성 비트·세션 모드·거부 사유·코어 세션 유지 계약이 프로필/역할/플랫폼 셀별로 테스트됨
  - [ ] 단독 모듈 세션 coarse/상세 경계, 정보량 제한 상대 거부 표현, view-only 강등 거부, 합성 envelope 3종 paths가 계약 테스트로 고정됨
  - [ ] 테스트 추적표로 테스트 누락·무관 테스트를 판별할 수 있고, PRD-2 8장 셀 전수가 덮임
- 의존: M2-01, M2-02, M0-13, M0-14, M0-15, M0-16, M1 #32·#34·#36(완료). 크기: L(매트릭스 군별 2 PR 분할 가능). 게이트: **게이트**(M2 게이트 항목).
- 기존 이슈 관계: #33(`ui.branding`은 상품 경로로 M4, 광고 비트 제외만 공유), #35(A안 수락 2026-12-26: Pending 계약의 원격 경로는 설정된 외부 endpoint + `ApprovalTransport` + fixture 경계이며 프로덕션 서버/HTTP binding은 M1 범위 밖 별도 후속; 계약 테스트는 fixture 경계를 명시), #37(R3-M1 음성 픽스처와 중복되지 않게 소유 구분), #39(무관).
- 검증 명령·증거: `cargo test --workspace`, capability/광고/assembled/session 계약 테스트 출력, `cd client && npm test`, `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .`, CI 실행 링크, 계약 테스트 추적표.

### M2-05. 식별자 단일 출처 완성과 단일 출처 검사 게이트

- 상태: 부분 착수(preflight 검사기·테스트 존재; W4가 2026-12-26 canonical CI gate denominator(14개)로 승격). **부분 차단: 남은 식별자 값·배선은 M2-06/M2-07과 조정하며, 구조는 현재 rete 값으로 완성 가능(M2-02 비의존). 결정값은 2026-12-26 수락(`M2-decision-record.md` D1-D6, P3)**
- 근거: PRD-3 16장 M2 내용·게이트("식별자는 빌드 설정 한 곳에서만 읽는다, 부록 F", "식별자 단일 출처 검사(리브랜딩 전제)"), PRD-1 0장 1항(개명 게이트·전면 Rete 치환), PRD-rest 부록 E·F, `M4-entitlement-design.md` 3·4·7장, `docs/prd/M2-decision-record.md`(D1-D6, P3), `client/build-identity.json`, `scripts/mobile/README.md`, `scripts/ci/check_identity_single_source.py`(+ 테스트 `scripts/ci/test_identity_single_source.py`), `scripts/ci/check_rename_readiness.py`(preflight).
- 작업:
  - 부록 F의 빌드 설정 항목(표시 이름, 아이콘·로고, 색상, 번들 ID·applicationId, 설정·데이터 경로, 서비스·가상 장치 식별자, 업데이트 채널·자산명, 기본 서버 주소)을 **기본 신원 문서 `client/build-identity.json` + 화이트라벨 overlay** 구조로 읽도록 완성한다. 기본 환경은 W3의 `client/build-identity.json`을 기준 값으로 쓰고, 개명 값 치환은 M2-06 개명 게이트가 이 기준 문서와 overlay 스키마에서 수행하게 한다.
  - 완료된 산출물을 재사용한다: W3 데스크톱 기본 신원(`client/build-identity.json`, `rete-build-identity`, `client/src-tauri/build.rs`, `client/scripts/build-identity.mjs`, `client/scripts/white-label-tauri.mjs`)과 W4/W14 모바일·web 소비(`scripts/mobile/white-label-config.mjs`, Android Gradle, iOS build scripts, `web/src/branding.rs`, `RETE_WHITE_LABEL_PLAN`·`RETE_WHITE_LABEL_ROOT`·`RETE_BUILD_IDENTITY`·`rete.whiteLabelPlan`·`rete.buildIdentity`), M4 #33의 화이트라벨 로더·스키마(`WhiteLabelConfig`, `rete-entitlement::white_label`, `rete-white-label-build`, `RETE_WHITE_LABEL_CONFIG`). 기본 신원과 화이트라벨 overlay는 별도 계층이며(기본 문서를 대체하는 두 번째 기본 원본을 만들지 않음), 다만 `crates/rete-module/src/entitlement/white_label.rs`의 `BASE_*` 상수는 아직 `client/build-identity.json` 값을 중복 보유하므로 M2-05에서 파생 정리를 완료한다(현재 preflight 검사기가 동기화 자체는 검사한다). P8 고지(제작사 `sqlpxc`, MIT 저작권·허가 고지, 실제 앱 식별 정보)는 브랜드·기본판 모두 고정으로 유지한다.
  - 소비 지점 전수(남은 항목 포함): 데스크톱(Tauri `productName`/`identifier`는 W3 생성 override, `build_info`, 앱 정보, 데이터·설정 경로, 서비스·가상 장치 식별자, 기본 서버, 업데이트 이름 — `BASE_*` 상수 파생 정리), Android(`namespace`·debug `.debug` 접미사·TV banner·in-app 아이콘·런타임 업데이트 템플릿은 아직 하드코딩), iOS(App Group `group.app.rete.ios`·URL scheme `rete`·`ios/project.yml` fallback·서명·`Updater` 런타임 템플릿), 웹 인증 realm/cookie/domain·배포 경로·로그 문구, 서버(설정 경로·DB·인증서 SAN·감사 경로 중 설정 대상·배포 산출물), 설치 프로그램/패키징(`hooks.nsh`, `linux/prerm`, 릴리스 산출물 이름), `.github/scripts/set-version.mjs`·`sign-update.mjs`·`release.yml`, 감사 로그 경로(PRD-3 형식 동결표, 구현이 이미 존재하므로 M2-06은 이주 규칙 결정), 릴리스 산출물 이름·프로필 ID(M2-09).
  - **기존 식별자 단일 출처 검사기 재사용·CI 게이트 승격**: `scripts/ci/check_identity_single_source.py`(+ 테스트 `scripts/ci/test_identity_single_source.py`)가 이미 기본 신원 스키마·값, Tauri 정적 fallback, `white_label.rs` `BASE_*` 동기화, 모바일 resolver·web branding 파생, iOS App Group/URL scheme/fallback, Android namespace·debug 접미사·archive·update 템플릿, 릴리스 매니페스트·staging·산출물 이름 파생을 검사하고, 하드코딩된 기본 신원 리터럴 스캔을 갖는다. 현재 `--check`는 unexpected 0건으로 통과하고 테스트 24개가 통과하지만 preflight/informational이며 `scripts/ci/gates.py`·`.github/workflows/ci.yml`·`docs/ci/CI_GATES.md`에 등록되지 않았다. M2-05는 새 중복 검사기를 만들지 않고 이 검사기와 테스트를 확장해 `--check`를 실제 CI 게이트로 승격·등록하고, 남은 소유권 공백(서버 설정·DB·인증서 SAN·토큰 도메인, 감사 경로, 설치 프로그램·패키징·릴리스 산출물 이름, 빌드 서명 설정, OS/서비스/가상 장치 식별자, 웹 인증 cookie/domain·로그 문구, 모바일 업데이터 런타임 템플릿, Cargo 패키지·바이너리·문자열)을 검사 대상에 포함하거나 명시적 허용 목록·후속 소유자로 분류한다. 검사 대상과 명시적 예외는 Rete 이름 기준으로 갱신한다(ALPN `rete/1`·`rete-direct/1`, Noise prologue, 페어링/PAKE/세션 키 레이블, persisted DPAPI entropy, `RETE_*`, `rete-*` 도메인 포함). 리터럴 중복 주입·생성물 불일치·검사기 누락의 음성 테스트를 둔다. `scripts/ci/check_rename_readiness.py`(+ `scripts/ci/test_rename_readiness.py`)는 개명 대상 스캔 preflight로 참고 연결하고 별도 CI 게이트 등록 여부를 결정한다.
  - 빌드 서명 설정(Gradle 속성 `rete.keystore`·`rete.keyAlias`·`rete.keyPassword`·`rete.keystorePassword`·`rete.server`·`rete.serverFp`; 환경 변수 `RETE_*`)은 결정 D5(전면 Rete 단일 이름, 키·인증서 자료 불변)에 따라 설정 한 곳에서 읽도록 배선한다(키 자료 자체는 옮기지 않음, M2-06·M2-08과 조정).
- 사용자 결정 대기: 없음 — 빌드 서명 설정 이름(D5), 데이터·감사 경로(D2/D3), 내부 식별자 노출(D4), 화이트라벨 지원 플랫폼 범위(P3)는 2026-12-26 수락됨(`M2-decision-record.md`). 설계 조정 항목: 기본판과 화이트라벨 스키마 호환·`BASE_*` 동기화/파생은 #33 소유자와 조정(기본 신원 + overlay 원칙 고정), 남은 소유권 공백은 이 이슈 구현 범위.
- 수용 기준:
  - [ ] 부록 F의 모든 설정 항목이 기본 신원 `client/build-identity.json` + 화이트라벨 overlay에 존재하고, 데스크톱·Android·iOS·웹·서버·스크립트 소비 지점이 생성/파생 상수를 읽으며, `white_label.rs` `BASE_*`가 기본 신원과 파생·동기화됨
  - [ ] 기준선에서 기본 신원 값은 현재 `rete` 값과 동일하고, 한 곳을 바꾸면 모든 파생 산출물이 함께 바뀌는 교차 대상 테스트가 있음
  - [ ] 기존 `scripts/ci/check_identity_single_source.py`(+ 테스트)가 확장되어 `--check`가 실제 CI 게이트(`scripts/ci/gates.py`·CI 워크플로·`docs/ci/CI_GATES.md`)로 등록되어 저장소에서 통과하고, 중복 리터럴 주입·생성물 불일치·검사기 누락 음성 테스트에서 실패함
  - [ ] 남은 소유권 공백(서버/감사/설치/서명/OS 식별자 등)이 검사 대상·후속 소유자로 빠짐없이 분류됨
  - [ ] wire/persisted/OS/env/도메인 식별자(`rete/1`, `rete-direct/1`, Noise/페어링/PAKE/세션 키 레이블, persisted DPAPI entropy, `RETE_*`, `rete-*` 도메인)가 모두 Rete 이름으로 명시되어 검사가 오탐하지 않음
  - [ ] #33 화이트라벨 로더·빌드 경로·P8 고지·업데이트 브랜드 신뢰 테스트가 회귀 없이 통과하고, 기본 신원+overlay 설정 스키마 호환성과 Android/Xcode 소비 배선 검증 방법이 문서화됨
- 의존: M2-E01(설정 항목·결정 기록), 기존 M4 #33 산출물(W3/W4/W14 완료분 포함 로더·빌드 경로 재사용·조정). M2-02와 독립(병행 가능). 크기: L(2–3 PR: 스키마·데스크톱·`BASE_*` 정리, Android/iOS/web/server/installer, 검사 게이트). 게이트: **게이트**(M2 게이트 "식별자 단일 출처 검사", 리브랜딩 전제).
- 기존 이슈 관계: #33(M4와 직접 겹침: W3 기본 신원·W4/W14 모바일/web 배선 완료분 위에 남은 통합 항목을 조정하고 M2-05가 `BASE_*` 동기화·서버/설치/서명 배선·검사 게이트를 완료; #33은 호스팅 발급·테마 UI·브랜드별 릴리스 잡 등 M4 범위로 열린 상태 유지), #35(무관), #37(R3-M5 소유 M2-09(#50)), #39(UI 로케일 문자열 치환은 M2-06·#39에서 조정, 이 이슈는 제품명 소스 배선까지).
- 검증 명령·증거: `cargo test --workspace`, `cargo test -p rete-entitlement`, `cargo test -p rete-module`, `cd client && npm test`, `node --test scripts/mobile/white-label-config.test.mjs`, `node --test .github/scripts/sign-update.test.mjs`, `python3 scripts/ci/check_identity_single_source.py --check --root .`, `python3 scripts/ci/test_identity_single_source.py`, `python3 scripts/ci/check_rename_readiness.py --check`, `python3 scripts/ci/run_gates.py --list` 등록 확인과 `python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates`, 교차 대상 테스트 출력, `python3 docs/prd/check_appendices.py docs/prd`.

### M2-06. 개명 게이트 집행 (부록 E + 상표·스토어 확인)

- 상태: **전면 집행 완료(2026-12-27, 사용자 지시 `개명 rrgo` 및 `레거시 유지 필요없음 다바꿔`)**. 상표·스토어 확인만 사용자 유예(deferral/waiver) 후속 항목이다. 모든 활성 코드·문서·wire·persisted·OS·빌드·업데이트 식별자는 `Rete`/`rete-*` 단일 이름이며 legacy 예외·별칭·fallback·이중 수용·허용 목록은 없다. 상세 결과는 `M2-06-rename-gate-report.md`에 있다.
- 근거: PRD-1 0장 1항(개명 게이트 1회·전면 Rete 치환), PRD-rest 부록 E 전체·부록 F, `docs/prd/M2-decision-record.md`(D1-D6, P1-P13, 2026-12-27 전면 치환 상태), `docs/prd/M2-06-rename-gate-report.md`, PRD-3 16장 M2 "리브랜딩(G1)", PRD-1 6장 승인 서명 도메인, `scripts/ci/check_rename_readiness.py`(preflight, tests `scripts/ci/test_rename_readiness.py`), `M2-preconditions.md` 2.4·5장, `docs/prd/M2-migration-design.md`.
- 작업:
  - M2-05 식별자 단일 출처 검사 통과와 M2-E01 결정 기록을 선행 조건으로 확인한 뒤, 부록 E 교체 표를 행 단위로 전면 집행한다. 각 행의 최종 Rete 식별자와 전면 치환 결과를 게이트 보고서 표로 대조한다.
  - 제품명 `Rete`(Tauri `productName`, UI en·ko·zh 문구), Rust 패키지·라이브러리·바이너리·경로 `rete-*`, 앱 식별자(`app.rete.*`, `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete`), 서버 DB(`rete.db`, `RETE_DB`), 환경 변수 `RETE_*`, 서명·파생 도메인 `rete-*`, 감사 로그 경로 `rete`, 내부·OS·persisted 식별자 `rete-*`/`Rete`, 업데이트 자산 `Rete_{version}_{profile}_{target}`·`Rete-update.json`·`rete-update-v1`을 전면 치환한다.
  - **wire/persisted 문자열도 전면 치환한다**: ALPN `rete/1`·`rete-direct/1`, Noise `rete e2e 9`, 페어링 `rete pairing 9`, PAKE `rete controller`/`rete host`, 세션 키 레이블(`rete control datagram`/`rete control`/`rete video`/`rete bulk`/`rete files`/`rete audio`), safety-code `rete safety code`, persisted DPAPI entropy(`rete control code secret v1`, `rete saved device code v1`, `rete host identity v1`, `rete pairing code v1`, `rete console identity v1`).
  - 파생·서명 도메인(`rete-approval-v1` 등)과 `RETE_*` 환경 변수도 `rete-*`/`RETE_*` 단일 이름으로 치환하며 legacy 도메인·env fallback·이중 수용은 없다.
  - 개명 게이트 보고서 작성: 부록 E 행별 전면 치환 결과, 사용자 결정값 인용, 상표·스토어 확인 증거(링크·날짜), 이전 식별자 잔존 0건 증거. `python3 scripts/ci/check_rename_readiness.py --check` preflight 출력을 첨부한다(체커는 아직 CI 게이트 아님).
  - M4 #33의 상품 토큰 도메인 `rete-entitlement-v1`·업데이트 형식 등과 겹치는 도메인은 #33 소유자와 함께 Rete 단일 이름 테스트를 조정한다.
- 사용자 결정 대기: 없음(부록 E·F·20장 결정은 2026-12-26 수락: D1-D6, P13; 2026-12-27 전면 치환). 상표·스토어 확인은 2026-12-27 사용자 지시로 유예(deferral/waiver, 확인 아님)했으며 후속 증거 항목이다. 남은 외부·실행 항목: rename gate 이후 CI/플랫폼 검증(pending), 상표·스토어 확인 증거(사용자 소유, 후속), UI zh·로케일 분리는 #39와 조정(비차단), M2-05 단일 출처·M2-E01 문서 범위 완료(2026-12-27)와의 순서.
- 수용 기준:
  - [ ] 부록 E의 모든 교체 대상 행이 전면 치환 완료로 빠짐없이 대조되고, 모든 식별자가 Rete 이름임
  - [ ] wire/persisted 문자열(ALPN `rete/1`·`rete-direct/1`, Noise/페어링/PAKE/세션 키 레이블, persisted DPAPI entropy)이 모두 Rete 이름으로 치환되고 관련 테스트가 통과함
  - [ ] `scripts/ci/check_rename_readiness.py`가 분류한 파생·서명 도메인(명시 목록·generic `rete-*-vN`·server 도메인·web session/cookie)이 모두 `rete-*` 이름으로 치환됨
  - [ ] `RETE_*`와 `rete-*` 서명·파생 도메인이 단일 이름으로 대표 키·도메인 전수 테스트에서 고정됨(legacy fallback·이중 수용 없음)
  - [ ] 식별자 단일 출처 검사가 개명 후에도 통과하고, 단일 설정 한 곳의 변경이 모든 플랫폼 파생 산출물에 반영됨
  - [ ] 상표·스토어 확인 완료 증거와 게이트 보고서가 존재하고, 이전 식별자 잔존이 0건임
  - [ ] M4 상품 토큰·업데이트 관련 도메인·자산 테스트(#33)가 Rete 단일 이름과 모순되지 않음
- 의존: M2-05(단일 출처·검사), M2-E01(결정 기록), 사용자 결정·상표/스토어 확인, M4 #33 조정. 크기: L(전면 치환 PR 분할). 게이트: **게이트**(개명 게이트, M2 패키징 전).
- 기존 이슈 관계: #33(M4 상품 토큰 도메인·업데이트 형식·화이트라벨 빌드 설정과 조정), #39(중국어 제거·로케일 분리 별도 트랙; zh 이름도 전면 치환했고 로케일 모듈 분리만 #39와 조정, #39 미완은 M2 게이트 비차단), #37(R3-M5 자산명 추적과 연결, M2 자산명은 M2-09), #35(무관).
- 검증 명령·증거: 개명 게이트 보고서, `python3 scripts/ci/check_rename_readiness.py --check` preflight 출력과 `python3 scripts/ci/test_rename_readiness.py`(체커는 preflight/informational, CI 게이트 아님), `python3 scripts/ci/check_identity_single_source.py --check --root .`와 `python3 scripts/ci/test_identity_single_source.py`, `rg`/검사 스크립트 이전 식별자 잔존 대조, `cargo test --workspace`, `cd client && npm test`, `node --test .github/scripts/sign-update.test.mjs`, `cargo test -p rete-entitlement`, `python3 -m unittest discover -s docs/prd/tests`, 최종 CI run 링크.

### M2-07. 리브랜딩 데이터 마이그레이션 검증 (M2 게이트)

- 상태: 부분 구현(2026-12-26, main `648d2d3`, CI run `51949662577` green). 서버 DB 기본 `rete.db`(`RETE_DB` 단일 override·충돌 fail-closed), 감사 기본 `rete` 경로(체인·grants·권한 보존·충돌 fail-closed)는 적용·테스트됐다. 2026-12-27 전면 rename gate로 모든 식별자가 Rete 이름으로 치환됐으며 legacy 경로·env fallback·이중 수용은 없다.
- 근거: PRD-3 16장 M2 게이트 "리브랜딩 데이터 마이그레이션 검증", PRD-rest 부록 E(서버 DB·환경 변수·서명 도메인·감사 로그 경로·빌드 설정·내부 식별자 행), `docs/prd/M2-decision-record.md`(D1-D4, D6), PRD-1 7장, PRD-3 형식 동결표 감사 저장 경로, PRD-3 9장 서명 도메인, `docs/prd/M2-migration-design.md`, 명시적 이주 헬퍼(`server/src/db_migrate.rs`·`server/DB_MIGRATION.md`, `crates/rete-audit/src/migrate.rs`·`rete-audit-migrate`).
- 작업:
  - M2-06 전면 치환 결과에 대해 이주·검증 픽스처를 구현한다. 각 행은 이전 경로(필요 시)→Rete 경로/N/A, 결정 근거, 명시적 이주 메커니즘, 백업·롤백, 테스트, 픽스처, 런타임 확인을 표로 남긴다.
  - **서버 DB**: `rete.db` 단일 파일명·`RETE_DB` 단일 override. 기존 제어 코드 바인딩·폐기 데이터 보존, 명시적 이주 도구(`server/src/db_migrate.rs`, CLI `--migrate-db <SOURCE> <TARGET>`, `RETE_DB_MIGRATE_FROM`, 테스트 `server/tests/db_migrate_cli.rs`)의 멱등성·실패 시 롤백·조용한 새 DB 생성 금지를 검증한다. legacy 파일명 자동 fallback은 없다.
  - **감사 로그**: 시스템 경로(`%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`)와 사용자 데이터 디렉터리 `rete/audit.log`를 검증한다. 해시 체인 연속성·부분 쓰기 복구·권한(0600 등)·명시적 이주(`rete-audit-migrate`)의 실패 롤백을 검증하고 기존 M1 저장소 테스트·코퍼스와 호환됨을 증명한다.
  - **데스크톱 설정·데이터 경로**: `app.rete.*`·`data_path` `rete`·서비스·가상 장치 식별자·iOS 공유 디렉터리 `Rete` 기준으로 `config.toml`, 페어링·기기 데이터, 레이아웃·주소록(`shared_data`), 창 상태 등이 Rete 경로에서 동작·보존되는지 Windows/macOS/Linux별로 검증한다. 비활성 모듈 데이터도 대상이며 실패 시 이전 데이터 롤백 + `temporarily_unavailable` + 감사를 확인한다.
  - **환경 변수·도메인**: `RETE_*` env와 `rete-*` 도메인 단일 이름이 대표 키·도메인 전수 테스트에서 동작하고 legacy fallback·이중 수용이 없음을 확인한다.
  - **내부 식별자·서비스**: 모든 내부·OS·persisted 식별자가 Rete 이름이며 프로필 교체 잔존 제거(M2-03·M2-08과 공동)를 검증한다.
- 사용자 결정 대기: 없음 — D1-D6은 2026-12-26 수락, 2026-12-27 전면 치환. 남은 구현·검증 항목: 명시적 이주·롤백 픽스처, 배포/볼륨 절차, Rete 경로·식별자 테스트.
- 수용 기준:
  - [ ] 부록 E의 데이터·이주 관련 모든 행에 Rete 경로·명시적 이주 또는 N/A 근거와 픽스처 테스트·롤백 테스트가 있음
  - [ ] 서버 DB와 감사 로그 명시적 이주가 데이터·해시 체인을 보존하고, 실패 시 롤백·`temporarily_unavailable`·감사 기록이 검증됨
  - [ ] 데스크톱 설정·데이터가 Rete 경로에서 보존되고 비활성 모듈 데이터 포함으로 검증되며, 모듈 비활성화만으로 데이터가 삭제되지 않으며 다운그레이드 처리가 선언·테스트됨
  - [ ] `RETE_*` 환경 변수·`rete-*` 도메인이 단일 이름으로 대표 키·도메인 전수 테스트를 통과하고 legacy fallback이 없음
  - [ ] 프로필 교체 잔존 자산·서비스 제거가 M2-03·M2-08 증거와 연결됨
- 의존: M2-06, M2-E01, M2-03, M2-02, M1 #34(감사 저장). 크기: L(데이터 묶음별 PR 분할: 서버/감사, 데스크톱 데이터, env·도메인·내부 식별자). 게이트: **게이트**(M2 게이트 항목).
- 기존 이슈 관계: #33(M4 상품 토큰 파일·도메인·환경 변수·화이트라벨 `data_path`와 조정), #35(M1 감사·원격 승인 저장 경로와 조정), #37(R3-M8과 무관), #39(로케일 파일 이주는 #39 이후, M2 데이터 이주와 분리).
- 검증 명령·증거: `cargo test -p rete-audit`, `cargo test -p rete-server`, 서버 DB 이주 테스트(`server/tests/db_migrate_cli.rs`), 감사 이주 테스트(`crates/rete-audit/tests/migration.rs`), `cargo test -p rete-entitlement`, `cargo test --workspace`, `python3 scripts/ci/run_gates.py`, 최종 CI run 링크.

### M2-08. 프로필 패키징과 산출물 검사 0건 (M2 게이트)

- 상태: 미착수. **부분 차단: M2-E01 12·13장·패키징 대상 결정 대기.** M2-06 개명 게이트는 2026-12-27 사용자 지시로 집행됐고(상표·스토어 확인은 사용자 유예), 검증은 pending이다. M1 게이트 완료·결정 수락(2026-12-26)은 해소됨.
- 근거: PRD-3 16장 M2 내용 "프로필 패키징"·게이트 "산출물 검사 0건(controller/agent/테스트 빌드)", PRD-1 0장 3항 G2(기본 full 바이너리, controller/agent 최소 권한·스토어 심사 프로필, 업데이트 자산명 프로필 ID), PRD-1 2장 G2·성공 지표, PRD-1 7장 프로필 시드·단계표·검사 오라클·자산/서비스 수명주기·프로필 교체 잔존 자산 제거, M0-17 19셀 매트릭스, M0-19 CI, M1 출하 0건 게이트 유예, `docs/prd/M2-decision-record.md`(D1-D6, P3).
- 작업:
  - 프로필별 패키징 파이프라인을 만든다: full·controller·agent 프로필 산출물을 프로필 feature 게이트로 빌드·패키징하고, 플랫폼·포맷 대상은 M2-E01 12장에서 확정된 범위를 따른다(최소 M0-17 19셀의 full·controller·agent 데스크톱과 controller 모바일 스토어 심사 근거 범위를 넘지 않는다). 단일 full 바이너리 원칙(G2)을 지키고 controller/agent에만 컴파일 제거를 적용한다.
  - 산출물 검사 0건을 M2 게이트 강도로 강제한다: controller 데스크톱 3셀은 호스트 전용 모듈 0건, agent 데스크톱 3셀은 agent 시드 표 밖 모듈 0건, 테스트 빌드 6셀은 기존 0건 기준 유지. 제외 모듈의 전용 의존성·chunk·권한·심볼·문자열·action 문자열 0건, 공유 의존성 잔존 구분, 양성 포함 검사, 독립 오라클·diff 대조, 스토어 권한 대조를 포함한다. M0-17 오라클의 셀 강도 표기·카운트 또는 동등한 M2 전용 강제를 이슈에서 일관되게 갱신하고 CI·게이트 보고서에 연결한다.
  - 프로필 단계표 현재 단계를 M1→M2로 갱신하고 `profile_matrix.json` stage·`CURRENT_STAGE`·생성기/드리프트 검사를 동기화한다. M3+ 신규 모듈은 단계 필터로 아직 들어오지 않음을 확인한다.
  - 설치·제거·프로필 교체 수명주기를 패키징과 연결한다(M2-03 자산/서비스 구현 소비): 프로필 교체 시 잔존 자산·서비스 제거는 설치 프로그램 책임이며, 프로필별 패키징 산출물에 포함할 자산·서비스·권한·아이콘·제거 동작을 검증한다.
  - 패키지 신원은 M2-05·M2-06 단일 출처/개명 값을 사용하고, 프로필별 산출물 이름은 M2-09 프로필 ID 규칙과 충돌하지 않게 한다. 각 산출물의 프로필·플랫폼·포함 시드·이름·설정 출처·서명/공증 상태(M2-10 인계)를 패키징 매니페스트로 남긴다.
- 사용자 결정 대기: M2-E01 12장의 프로필별 대상 플랫폼·패키지 포맷·설치 범위, 패키지 아이콘·설치 문구의 브랜드/제품 결정(부록 F·P8 범위 내). 2026-12-26 수락 완료: 빌드 서명 설정 이름(D5), 화이트라벨 지원 플랫폼 범위(P3), M1 게이트 완료·#35 A안 수락, 상표·스토어 확인은 별도 사용자 소유 대기. 대기 값은 `M2-decision-record.md` §7.4에 비워 둔다.
- 수용 기준:
  - [ ] controller 데스크톱 3셀·agent 데스크톱 3셀·테스트 빌드 6셀에서 산출물 검사 0건이 M2 게이트 차단 조건으로 통과하고, 음성 테스트로 누락 0건 검사가 실제 실패함
  - [ ] 프로필 시드·포함 목록이 독립 오라클과 일치하고 양성 포함 검사·diff 오라클·스토어 권한 대조가 통과함
  - [ ] 프로필 단계표·`profile_matrix.json` stage가 M2로 동기화되고 매니페스트 드리프트·매트릭스 계약 검사가 통과함
  - [ ] 프로필별 패키징 산출물이 만들어지고, 자산·서비스 설치/제거·프로필 교체 잔존 제거가 테스트로 확인되며, 프로필 간 산출물 덮어쓰기가 없음
  - [ ] 패키징 매니페스트에 프로필·플랫폼·시드·식별자 출처·서명/공증 상태가 기록됨
- 의존: M2-E01(12·13장), M2-06(개명 게이트 후 패키징), M2-02, M2-03, M2-05; M0-17, M0-19. 크기: L(패키징 스크립트·워크플로, 산출물 강제·오라클, 설치 수명주기 2–3 PR 분할). 게이트: **게이트**(M2 게이트 항목).
- 기존 이슈 관계: #35(A안 수락 2026-12-26; 프로덕션 승인 서버는 별도 후속), #33(M4 화이트라벨 빌드는 기존 프로필 위에 브랜드 설정만 얹음; W4/W14 배선과 조정, M2 패키징은 브랜드별 포크 없이 재사용 가능한 프로필 패키징을 제공하고 브랜드별 릴리스 잡·키는 M4 유지), #37(R3-M5의 M1 출하 0건 게이트 전용 이슈 미배정을 M2-01·M2-08 증거로 연결하되 M1 소유자와 확인; R3-M5 M2 자산명 항목은 M2-09(#50) 소유), #39(무관).
- 검증 명령·증거: `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .`, `python3 scripts/ci/run_matrix_cell.py --cell controller-windows --out-dir ci-artifacts/cells/controller-windows` 등 셀 실행, `python3 scripts/ci/run_profile_matrix.py --final --root . --artifacts-root <artifacts> --enforce-gate`, `python3 scripts/ci/check_store_permissions.py --root .`, `python3 crates/rete-module/scripts/generate_profile_matrix.py --check`, `cargo test --workspace`, `cd client && npm test`, CI run 링크·산출물 번들·패키징 매니페스트.

### M2-09. 업데이트 자산 프로필 ID 규칙 집행

- 상태: 구현·테스트 반영(2026-12-27; canonical `Rete_{version}_{profile}_{target}` 자산, `Rete-update.json`·`rete-update-v1`, 데스크톱/Android/iOS 프로필 선택·교차 프로필 거부, 기본판 브랜드 필드 거부, 화이트라벨 채널 바인딩, 릴리스 노트·`SHA256SUMS`·매니페스트 이름 정합 테스트). **잔여: 실제 릴리스 산출물·CI 실행 증거(M2-11)**. 결정 A 수락(2026-12-26, `M2-decision-record.md` D6), 2026-12-27 `레거시 유지 필요없음 다바꿔`로 전면 Rete 집행: legacy 별칭·이중 수용 없음. **M2-06·M2-08·M2-05 선행/M2-11 증거 수집**
- 근거: PRD-1 0장 3항 G2("업데이트 자산명에 프로필 ID를 넣어 프로필 간 덮어쓰기를 막는다"), PRD-rest 부록 E "업데이트 설정·자산명" 행(`rete` 계열 + 프로필 ID, M2에서 집행), `docs/prd/M2-decision-record.md`(D6), 부록 F(업데이트 채널·자산명에 브랜드 ID와 프로필 ID), 18장 T29, M0-issue-map 지연·연기 추적, `M4-entitlement-design.md` 4장, `client/build-identity.json`·`.github/scripts/sign-update.mjs`·`.github/workflows/release.yml`·데스크톱/Android/iOS 업데이터 기준선.
- 작업:
  - 기본판 빌드의 업데이트 자산명에 프로필 ID를 포함하는 규칙을 집행한다(G2, 부록 E). 화이트라벨의 기존 `{brand}`·`{profile}`·`{version}`·`{target}` 템플릿 규칙과 같은 원칙을 따르며, 기본판은 `client/build-identity.json` 템플릿 `Rete_{version}_{profile}_{target}`, `full`은 `Rete_{version}_full_{target}`, 매니페스트 `Rete-update.json`, 형식 `rete-update-v1`을 사용한다. legacy 자산 별칭·profile-less 별칭·이중 수용은 없다.
  - 릴리스 파이프라인(`.github/workflows/release.yml`)의 수집·업로드·릴리스 노트·`SHA256SUMS.txt`·체크섬과 `.github/scripts/sign-update.mjs`의 매니페스트 자산 키를 프로필별 산출물에 맞춰 갱신한다. 프로필별 자산이 같은 버전·타깃에서 서로 덮어쓰지 않고 모두 매니페스트에서 구별되어야 한다.
  - 업데이트 클라이언트 3종의 자산 선택을 프로필 인식으로 바꾼다: 데스크톱(`client/src-tauri/src/update/`, `build_info`), Android(`core/Update.kt`, `UpdateManifest.kt`), iOS(`Core/Updater.swift`). 자신의 빌드 프로필 자산만 선택하고 다른 프로필 자산은 거부한다. 기본판은 기존대로 브랜드 필드가 있는 매니페스트를 거부한다.
  - 기본판 매니페스트에 profile 필드를 추가하는 경우의 스키마·구버전 호환을 정의하고 M4 #33의 `brand_id`·`profile`·`channel`·`signing_key_id` 및 `BrandUpdateTrust::accept` 계약·테스트를 깨지 않는다. 화이트라벨 교차 브랜드·교차 프로필·교차 채널 거부는 유지한다.
  - 테스트: 프로필 간 자산명 충돌 0건, 각 클라이언트가 자기 프로필 자산을 선택, 다른 프로필/타깃 자산 거부, 매니페스트 변조 거부, `SHA256SUMS`·릴리스 노트 이름 일치, 화이트라벨 회귀 없음.
- 사용자 결정 대기: 없음 — 기본판 업데이트 자산·프로필 규칙은 2026-12-26 결정 A로 수락됐고 2026-12-27 `레거시 유지 필요없음 다바꿔`로 전면 Rete 자산·매니페스트만 사용한다(`M2-decision-record.md` D6). 남은 구현 항목: 릴리스 산출물 증거·테스트.
- 수용 기준:
  - [ ] 모든 프로필·플랫폼·타깃의 릴리스 자산명이 결정된 규칙에 따라 프로필 ID를 포함하고, 프로필 간 이름 충돌·덮어쓰기 0건임
  - [ ] 데스크톱·Android·iOS 업데이터가 컴파일된 프로필의 자산만 선택하고 교차 프로필 자산을 거부하며, 테스트로 양성·음성 케이스가 고정됨
  - [ ] `.github/scripts/sign-update.mjs`·`release.yml`·`SHA256SUMS.txt`·릴리스 노트·매니페스트 자산 키가 같은 이름 규칙을 쓰고 결정된 호환 정책을 따름
  - [ ] 화이트라벨 브랜드/프로필/채널/키 바인딩 거부 테스트와 기본판의 브랜드 매니페스트 거부가 회귀 없음
  - [ ] 결정된 Rete 자산명·채널 정책(`M2-decision-record.md` D6)에 맞춰 릴리스·업데이터·문서가 갱신되고 legacy 별칭·이중 수용이 없음
- 의존: M2-08, M2-06, M2-E01(이름·호환 결정), M2-05(설정 단일 출처), M4 #33 스키마 조정. 크기: M(2 PR: 서명·CI·매니페스트, 클라이언트 3종·테스트). 게이트: **게이트**(G2·부록 E M2 집행; M2 패키징·업데이트 경로 완료 조건).
- 기존 이슈 관계: #33(M4 화이트라벨 업데이트 신뢰·자산 템플릿과 공존; 브랜드별 릴리스 잡·키 보관은 M4 유지, M2-09는 기본판 프로필 ID 규칙·기존 계약 보호), #37(R3-M5의 "업데이트 자산명 프로필 ID(M2) 전용 이슈 미배정"을 이 이슈(M2-09(#50) 소유자)로 추적), #39(무관), #35(무관).
- 검증 명령·증거: `node --test .github/scripts/sign-update.test.mjs`, `cargo test --workspace`, `cargo test -p rete-entitlement`, 데스크톱 업데이트 테스트, Android `cd android && ./gradlew testDebugUnitTest -Prete.abis=x86_64`, iOS `cd ios && xcodegen generate && xcodebuild -project Rete.xcodeproj -scheme Rete -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 17' test`(기여자 명령은 `docs/development.md` 기준), 릴리스 자산명 픽스처·교차 프로필 거부 테스트, CI 실행 링크·릴리스 노트/체크섬 샘플.

### M2-10. macOS 공증·iOS 서명 완료 (M2 게이트)

- 상태: 미착수. **부분 차단: 소유 정책은 2026-12-26 수락(P4 제작사 소유·고객사 브랜드 서명 허용, P5 제작사 계정 기본·화이트라벨 고객사 계정 옵션); Apple 자격 증명·팀 ID·인증서 시크릿·notary 자격 증명·iOS export method는 외부 제공 대기, 상표·스토어 확인은 사용자 소유 대기**
- 근거: PRD-3 16장 M2 내용 "공증 병행"·게이트 "macOS 공증·iOS 서명 완료", PRD-rest 20장 열린 결정(코드 서명 인증서 소유자, 앱 스토어 등록 계정 주체), `docs/prd/M2-decision-record.md`(P4, P5), 부록 E 빌드 서명 설정, 부록 F 키 보관·표시 규칙, 현재 `docs/building.md`·`docs/ios.md`·`.github/workflows/release.yml`(macOS ad-hoc 서명·미공증, iOS 서명 없는 IPA).
- 작업:
  - **macOS**: Developer ID Application 서명 신원을 `client/src-tauri/tauri.macos.conf.json`의 ad-hoc `signingIdentity: "-"`에서 시크릿/환경 설정으로 주입하고 Hardened Runtime·기존 entitlements를 유지한다. 앱·중첩 헬퍼·dmg를 서명한 뒤 `notarytool`로 공증하고 앱/dmg에 티켓을 stapling한다. CI 릴리스 워크플로에 서명·공증·검증 단계와 시크릿/변수 계약을 추가하고, 모든 출하 macOS 프로필 패키지(M2-08 범위)에 적용한다. 인증서 만료·키체인·중첩 코드 서명 순서를 문서화한다.
  - **iOS**: 실제 Apple Developer 계정 서명으로 IPA를 만든다. `ios/scripts/build-ipa.sh`의 `TEAM_ID`/`EXPORT_METHOD` 경로를 릴리스 기본으로 전환하고, 앱·Broadcast 확장·App Group(`group.<bundle-id>`, M2-06 단일 출처) 프로비저닝·entitlements·서명 신원을 CI 시크릿으로 주입한다. App Store Connect 업로드 필요 여부·등식(export method)은 사용자 결정에 따른다. 릴리스 자산명은 M2-09 규칙에 따라 `ios-unsigned.ipa` 표기를 정리한다.
  - 시크릿·인증서·키 자료는 저장소·문서에 값을 두지 않는다(부록 F 키 보관 규칙). 서명 자격 증명이 없을 때 릴리스가 조용히 ad-hoc/unsigned로 떨어지지 않게 실패 또는 명시 경고 정책을 정한다.
  - 게이트 보고서에 서명·공증 명령 출력, 티켓·stapler 검증, CI 실행 링크, 설치·실행 확인을 첨부한다.
- 사용자 결정 대기: Apple Developer Team ID·인증서·프로비저닝 시크릿·notary 자격 증명(외부 제공), iOS export method 및 App Store 제출 필요 여부, 서명 대상 프로필·플랫폼 범위(M2-E01·20장과 정합 중 P3 데스크톱 우선 결정), 상표·스토어 확인 증거(사용자 소유, 미제공). 2026-12-26 수락 완료: 코드 서명 인증서 소유자(P4 제작사, 고객사 브랜드 서명 허용), 앱 스토어 등록 계정 주체(P5 제작사 기본, 화이트라벨 고객사 계정 옵션), 빌드 서명 설정 이름(D5). 대기 값은 `M2-decision-record.md` §7.4에 비워 둔다.
- 수용 기준:
  - [ ] macOS 출하 패키지가 Developer ID로 서명·Hardened Runtime 적용·공증·stapling되고, `codesign --verify --deep --strict --verbose=2`, `spctl --assess --type execute --verbose=4`, `xcrun stapler validate`가 통과함
  - [ ] macOS 클린 환경에서 quarantine 우회(`xattr -dr`) 없이 실행됨을 증명하고 릴리스 노트·`docs/building.md`의 ad-hoc 안내를 갱신함
  - [ ] iOS IPA가 실제 Apple 서명(앱+확장+App Group entitlements/provisioning)으로 생성되고 `codesign -dv`, `security cms -D`, entitlement·App Group 검증이 통과하며, 릴리스 워크플로가 서명된 IPA를 게시함
  - [ ] 서명된 iOS 빌드가 기기 설치·실행(또는 결정된 배포 경로) 증거를 남기고 `docs/ios.md`가 갱신됨
  - [ ] 릴리스 CI가 서명 자격 증명 누락 시 조용히 unsigned로 게시하지 않으며, 키 자료 비커밋이 확인됨
- 의존: M2-08(서명 대상 패키지), M2-06(식별자·빌드 서명 설정), M2-09(자산명 조정), M2-E01, 사용자 결정·Apple 자격 증명. 크기: L(2 PR: macOS 공증, iOS 서명; 외부 자격 증명 대기는 일수 제외). 게이트: **게이트**(M2 게이트 항목).
- 기존 이슈 관계: #33(M4 화이트라벨 빌드의 브랜드별 서명 키·릴리스 잡·키 보관은 M4; M2-10은 기본 프로필 패키지 서명·공증이며 브랜드 키와 분리), #37(직접 관계 없음), #39(무관), #35(무관). PRD-rest 20장 결정이 M4 설계 7장에도 동일하게 남아 있음.
- 검증 명령·증거: `codesign --verify --deep --strict --verbose=2 <app>`, `spctl --assess --type execute --verbose=4 <app>`, `xcrun stapler validate <app|dmg>`, `xcrun notarytool log <id>`, `codesign -dv --verbose=4 <Payload/App.app>`, `security cms -D -i <embedded.mobileprovision>`, `xcodebuild -exportArchive` 로그, 릴리스 CI 실행 링크, 설치·실행 확인 기록, 갱신된 `docs/building.md`·`docs/ios.md`.

### M2-11. M2 게이트 검증 패키지

- 상태: 미착수. **선행 이슈 전부 및 M2-E01 문서 범위 완료(2026-12-27)·사용자 결정 대기 값(`M2-decision-record.md` §7.4) 의존**
- 근거: PRD-3 16장 M2 게이트, M0-21 `M0-gate-report.md` 형식, `docs/prd/M1-gate-report.md`(판정: M1 완료, 2026-12-26), `docs/prd/M1-approval-org-server-decision.md`(A안 수락), `docs/prd/M2-decision-record.md`(2026-12-26 수락), 이 문서 0장·4장, PRD-1 7장 프로필 단계표("단계 전진은 릴리스 게이트에서 ... 현재 단계를 갱신해 선언").
- 작업:
  - M2 게이트 보고서(예: `docs/prd/M2-gate-report.md`)를 작성한다. PRD-3 16장 M2 내용·게이트 5항목, M2 진입 전제(파일럿·clipboard.files·`M1-gate-report.md` M1 완료 판정·M1 게이트·#35 A안 수락), M2 범위 이슈 전부, M2-E01·`M2-decision-record.md` 결정 기록을 증거(커밋, 실제 CI 실행 링크, 명령 출력, 산출물 번들, 서명·공증 기록, 마이그레이션 보고서, 단일 출처 검사, capability 추적표, 0건 매트릭스, 패키징 매니페스트)에 1:1 매핑한다. 허위 CI 링크·미실행을 통과로 적지 않는다. 기존 `M1-gate-report.md`의 M1 완료 판정과 근거를 인용하되, M2 진입 전제의 잔여(clipboard.files 보고서, M2-E01 PRD, 상표·스토어)를 구분한다. #35 A안 수락과 프로덕션 승인 서버 미구현(별도 후속)을 구분해 기록한다.
  - 최종 커밋에서 전체 게이트 명령을 재실행하고 결과를 기록한다. `m2`·`게이트` 이슈 전부 완료와 결정 기록 완료를 확인하고, 미해소 차단이 있으면 M2 완료 선언을 보류하고 차단 목록을 남긴다.
  - 프로필 단계표 M1→M2 갱신이 아직이면 PRD-1 7장 단계표와 `CURRENT_STAGE`/`profile_matrix.json` stage를 동기화하고 드리프트 검사를 통과시킨다(M2-08과 중복 배치하지 않음).
  - #37의 M2 항목(M2-09(#50) 소유), #35 A안 scope 수락 상태(프로덕션 승인 서버는 미구현 후속), #33 M4 조정 결과(W3/W4/W14 완료분·2026-12-26 제품 결정 포함), #39 비차단 상태(Main 소유)를 보고서에 기록한다(기존 이슈를 대신 닫지 않는다).
- 수용 기준:
  - [ ] PRD-3 16장 M2 게이트 5항목 전부가 실제 증거와 함께 통과하고, M2 내용(기존 Optional 등록·리브랜딩·프로필 패키징·공증) 전부가 완료 증거를 가짐
  - [ ] `M1-gate-report.md` M1 완료 판정(2026-12-26)과 근거가 기록되고, M2 진입 전제(M1 게이트 완료·#35 A안 수락·clipboard.files 검증) 통과가 확인됨(프로덕션 승인 서버 미구현과 상표·스토어 대기를 구분)
  - [ ] 모든 M2 이슈와 M2-E01 결정이 완료·결정됨으로 대조되고, 미해소 항목은 차단으로 표기됨
  - [ ] 프로필 단계 M2 선언이 PRD-1 7장·`profile_matrix.json`·코드에서 일치하고 매니페스트/매트릭스 드리프트 검사가 통과함
  - [ ] 게이트 보고서에 실행 명령·결과·CI 링크·증거 파일 경로가 있고, 증거 없음·미실행과 실패를 구분함
- 의존: M2-E01, M2-01–M2-10. 크기: M(CI 재실행·증거 수집 포함). 게이트: **게이트**(M2 게이트 보고서). PR 1개: 가능.
- 기존 이슈 관계: #37(M2 상태 기록, 이슈 소유자 확인), #35(M1 차단 해소 확인), #33(M4 조정 기록), #39(비차단 기록), #38(M0 Epic과 별개; 새 M2 Epic은 #40, M2-issue-map).
- 검증 명령·증거: 2장 검증 명령 묶음 전체 재실행 출력, `python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates`, `python3 scripts/ci/run_profile_matrix.py --final --root . --artifacts-root <artifacts> --enforce-gate`, `cargo test --workspace`, `cd client && npm test`, `python3 docs/prd/check_prd_consistency_v5.py docs/prd`, `python3 docs/prd/check_appendices.py docs/prd`, `python3 docs/prd/gen_inventory.py --check`(clean checkout: `cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs` 선행, 2장 참조), `python3 scripts/ci/check_identity_single_source.py --check --root .`, `python3 scripts/ci/check_rename_readiness.py --check` preflight 출력(CI 게이트 아님), 서명·공증 CI 실행 링크, M2 게이트 보고서.

## 2. M2 게이트 체크리스트

게이트 항목과 범위 완료 항목을 분리한다. M2 완료 선언은 진입 전제·게이트 5항목·범위 완료가 모두 충족될 때만 한다. 결정 대기 항목이 남아 있으면 값을 창작하지 말고 게이트를 보류한다.

**진입 전제 (M2 확산 착수 전)**
- [x] M1 게이트: `docs/prd/M1-gate-report.md` 2026-12-26 M1 완료 판정 — PRD-3 15장 terminal·mic 수용 기준 전부 + agent 빌드 검사 0건 + controller 빌드 검사 0건, 증거·CI 링크(run `51929584049`·`165daa0`) 기록 (M2-01 검증 보고서에서 확인)
- [x] M1 #35 원격 승인 채널 차단 해소 — A안 수락(설정된 외부 endpoint + `ApprovalTransport` + fixture; 프로덕션 서버·HTTP binding은 M1 범위 밖 별도 후속)과 M1 게이트 완료 확인 (수락 기록은 `M1-approval-org-server-decision.md`·`M2-decision-record.md`)
- [x] M1 lifecycle hook(`OnEnable`·`OnDisable`·`OnPolicyDeny`) 결정 A(pure dispatch·host 연결로 M1 충족, 61종 seed 빈 목록·프로덕션 invocation 0건, 실제 seed 선언은 M2-03 입력) 기록·연결 (M2-01, M2-03; 결정 D7)
- [x] `clipboard.files` bulk형 1종을 파일럿과 같은 틀로 검증, 15장 미검증 목록 보고서 기록 (M2-01 완료 2026-12-26, `M2-01-clipboard-files-report.md`·CI run `51949662577` green)
- [x] PRD-rest 12·13·14·17·19장과 M2 결정 기록·게이트 정합 (M2-E01 2026-12-27: 장·결정 추적표 `M2-decision-record.md` §7·프로필 단계 규칙 작성 완료; 사용자 결정 대기 값은 §7.4에 유지)

**M2 게이트 (PRD-3 16장 M2 행 5항목)**
- [ ] ① 산출물 검사 0건(controller/agent/테스트 빌드) — controller 데스크톱 3셀·agent 데스크톱 3셀·테스트 빌드 6셀, CI 차단 증거 (M2-08)
- [ ] ② capability 계약 테스트 — 호환 매트릭스 전 셀·기존 Optional 20종 광고/거부/세션 계약·추적표 (M2-04)
- [ ] ③ 리브랜딩 데이터 마이그레이션 검증 — DB·감사 경로·설정/데이터·env/도메인·Rete 경로·롤백 (M2-07)
- [ ] ④ macOS 공증·iOS 서명 완료 — 서명·공증·stapling·프로비저닝·설치 증거 (M2-10)
- [ ] ⑤ 식별자 단일 출처 검사(리브랜딩 전제) — 기존 `check_identity_single_source.py`의 CI 게이트 승격·단일 빌드 설정·소비 지점 전수·CI 검사 음성 테스트 (M2-05, 개명 후 재검증 M2-06)

**M2 내용·범위 완료 (증거 목록)**
- [ ] 기존 Optional 20종 런타임·매니페스트 등록 완성, 누락/중복 0건 (M2-02)
- [ ] M2 소비자 필드: 첫 소비가 M2인 4묶음(서명 매니페스트, 설정/데이터 마이그레이션, assets/services, data_retention) + `shared_data` M2 소비자(주소록·레이아웃; M1 `core.identity` 페어링 포함) (M2-03)
- [ ] 개명 게이트 전면 집행: 부록 E 행별 Rete 치환 완료, wire·persisted·env·도메인·OS·자산 전면 치환, 상표·스토어 확인 (M2-06)
- [ ] 프로필 패키징: 프로필별 산출물·설치/제거·프로필 교체 잔존 제거, M2 단계표 동기화 (M2-08)
- [ ] 업데이트 자산 프로필 ID 규칙 집행: 데스크톱·Android·iOS·서명 스크립트·릴리스 노트/체크섬 (M2-09)
- [x] M2-E01 PRD-rest 장·결정 추적표·게이트 정합 완료(2026-12-27; 미수락 결정 값은 §7.4 대기) (M2-E01)
- [ ] M2-11 게이트 보고서 통과 (M2-11)

**공통 검증 명령 묶음 (최종 커밋 기준)** — 기여자 테스트 명령은 `docs/development.md`, CI 게이트 로컬 재현은 `docs/ci/CI_GATES.md`를 따른다.
- [ ] `python3 docs/prd/check_prd_consistency_v5.py docs/prd` → FAIL 0 / WARN 0
- [ ] `python3 docs/prd/check_appendices.py docs/prd` → PASS
- [ ] `python3 docs/prd/gen_inventory.py --check` → OK 미매핑 0건 (clean checkout: `cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs`로 `client/src/lib/riv_web.wasm` 선행; CI gates/python-tests도 같은 선행 단계 실행)
- [ ] `python3 crates/rete-module/scripts/generate_seed_manifests.py --check` / `generate_registry_bindings.py --check` / `generate_profile_matrix.py --check` → drift 0
- [ ] `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .` 및 M2 게이트 셀 최종 실행 → 0건
- [ ] `python3 scripts/ci/check_store_permissions.py --root .` → gate 셀 불일치 0
- [ ] `python3 scripts/string_guard.py` 및 기준선 불변 검사, `python3 scripts/ci/check_manifest_strings.py --root .` → 통과
- [ ] `python3 scripts/ci/check_identity_single_source.py --check --root .` → unexpected 0건, `python3 scripts/ci/test_identity_single_source.py` → 통과, `python3 scripts/ci/run_gates.py --list`에 등록 확인(14개 게이트, W4 승격 2026-12-26)
- [ ] 신규·기존 CI 게이트 묶음 `python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates` → 전 게이트 통과(식별자 단일 출처 검사 포함; clean checkout은 `client/src/lib/riv_web.wasm` 선행)
- [ ] `python3 scripts/ci/check_rename_readiness.py --check` → preflight 보고 오류 0(결정 마커 포함; 2026-12-26 결정 반영 후 unresolved 0; CI 게이트 아님) 및 `python3 scripts/ci/test_rename_readiness.py` 통과
- [ ] `cargo test --workspace`, `cd client && npm test`, `node --test .github/scripts/sign-update.test.mjs`, Android `cd android && ./gradlew testDebugUnitTest -Prete.abis=x86_64`, iOS `cd ios && xcodegen generate && xcodebuild -project Rete.xcodeproj -scheme Rete -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 17' test` → 통과
- [ ] 릴리스 서명·공증 실제 CI run 링크와 산출물·패키징 매니페스트·M2 게이트 보고서 (M2-10, M2-11)

**결정 대기·차단 목록 (미해소 시 게이트 보류)**
- [x] 번들 ID·applicationId(결정 D1), 서버 DB 파일명(D2), 감사 로그 경로(D3), 내부 식별자 노출(D4), 빌드 서명 설정 이름(D5) — 2026-12-26 수락(`M2-decision-record.md`), 구현은 해당 이슈에서 잔여
- [x] 업데이트 자산명 규칙·호환 정책·기본판 profile 필드(미도입) — 2026-12-26 결정 D6 수락, 구현 M2-09 잔여
- [x] 서명 인증서 소유자·앱 스토어 계정 주체(P4/P5 수락); [ ] Apple 자격 증명/팀 ID/export method/App Store 제출(외부 대기), 상표·스토어 확인 증거(사용자 소유 대기)
- [x] PRD-rest 12·13·14·17·19장 M2 범위 작성(2026-12-27); [ ] 패키징 대상 플랫폼·포맷·설치 범위, 프로필 단계 M2 선언 시점, 매니페스트 서명 형식·키 운용, 데이터 삭제 UX·다운그레이드 처리, 서명 대상 프로필·플랫폼 범위, 패키지 아이콘·설치 문구 결정 (`M2-decision-record.md` §7.4에 값 비움)
- [x] PRD-rest 20장 M2 관련: 웹 콘솔 Controller Web 표기 정책(P9: 61종 표 유지·M2-04 검증), 화이트라벨 지원 플랫폼 범위(P3: 데스크톱 우선·모바일 후속) — 2026-12-26 수락
- [x] wire/persisted·파생 도메인 전면 치환(D4: 2026-12-27 `레거시 유지 필요없음 다바꿔`로 전면 Rete 치환) — 수락·집행
- [ ] 상표·스토어 확인 완료 증거 (사용자 소유, 미제출; rename gate 차단)

## 3. 의존성 그래프와 생성 순서

하드 간선(완료 전 착수 불가)과 소프트 간선(착수 가능하나 완성·대조는 선행 완료 뒤)을 구분한다.

```text
M2-E01 ──> M2-02, M2-03, M2-05, M2-06, M2-07, M2-08, M2-09, M2-10, M2-11
M1 게이트(#32,#34,#36,#35 A안 수락; M1-gate-report.md 2026-12-26 M1 완료) ──> M2-01(2026-12-26 완료; clipboard.files 검증 보고서)
M2-01 ──> M2-02
M2-01 + M2-02 ──> M2-04
M2-02 ──> M2-03
M2-E01 + M4 #33(W3/W4/W14 완료분 포함) ──> M2-05 ──> M2-06(개명 게이트)
M2-06 + M2-E01 + M2-03 + M2-02 (+ M1 #34 감사) ──> M2-07(데이터 이주 검증)
M2-02 + M2-03 + M2-05 + M2-06 + M2-E01 ──> M2-08(프로필 패키징)
M2-06 + M2-08 + M2-E01 + M2-05 ──> M2-09(업데이트 자산 프로필 ID; + M4 #33 조정)
M2-06 + M2-08 + M2-09 + M2-E01 (+ 사용자 결정·Apple 자격 증명) ──> M2-10(macOS 공증·iOS 서명)
M2-01..M2-10 + M2-E01 ──> M2-11(M2 게이트 패키지)
소프트: M2-05 ← M4 #33(로더·스키마 재사용·조정), M2-06 ↔ #33(도메인), M2-09 ↔ #33(브랜드 매니페스트), M2-07 ↔ #33(토큰 도메인·데이터 경로), M2-08 ← #39(호환만, 비차단)
```
M2-05는 M2-02에 의존하지 않는다(M2-E01·M4 #33 조정과 병행 가능; 결정값은 수락됐고 M2-06 게이트에서 치환).

- 임계 경로: M1 게이트(2026-12-26 M1 완료·#35 A안 수락) → M2-01(2026-12-26 완료) → M2-02 → M2-08 → M2-09/M2-10 → M2-11. 병행 임계 분기: M2-E01/M2-05 → M2-06 → M2-07/M2-08. M2-E01 문서 범위 완료(2026-12-27)와 남은 사용자 결정 대기 값, M2-10 외부 자격 증명 대기, 상표·스토어 확인 대기는 병행 대기할 수 있다.
- 병렬 가능: M2-03·M2-04는 M2-02 이후 독립 진행 가능하고, M2-05는 M2-02와 무관하게 M2-E01·M4 #33 조정과 병행 가능하다. M2-10의 Apple 계정·시크릿 준비는 M2-08과 병행 가능하나 완료는 패키징 이후다.
- GitHub 생성 순서(2026-12-26 등록): M2-E01(#41) → M2-01(#42) → M2-02(#43) → M2-03(#44) → M2-04(#45) → M2-05(#46) → M2-06(#47) → M2-07(#48) → M2-08(#49) → M2-09(#50) → M2-10(#51) → M2-11(#52). Epic은 #40이다.
- 이슈 수: 총 12개(코드 11개 + 선행 errata 1개). 크기 분포: M 4개(M2-E01, M2-01, M2-09, M2-11), L 8개(M2-02, M2-03, M2-04, M2-05, M2-06, M2-07, M2-08, M2-10). L 이슈는 본문에 PR 분할을 적었다. 수치는 외부 대기·결정 시간을 제외한 낙관 추정이다.

## 4. M2 완료 판정 체크리스트 요약

- M2 완료 = `2. M2 게이트 체크리스트`의 진입 전제 + 게이트 5항목 + 범위 완료 전부 충족 + 결정 대기 0건 + M2-11 보고서 통과.
- 게이트 통과만으로 범위 완료가 아니면 "게이트 통과"와 "M2 완료"를 분리 표기한다(M0-21 선례).
- M1 게이트(#35 A안 수락 포함), 2026-12-26 결정 기록, M2-01 `clipboard.files` 검증 보고서, M2-E01 PRD-rest 12·13·14·17·19장·결정 추적표는 2026-12-27 기준 해소·작성됐다. 사용자 결정 대기 값(`M2-decision-record.md` §7.4: 패키징 대상, 프로필 단계 M2 선언 시점, 매니페스트 서명 형식·키 운용, 데이터 삭제 UX·다운그레이드 처리, 서명 대상 범위, 패키지 아이콘·문구)과 상표·스토어·외부 자격 증명 대기가 남아 있으면 M2 확산 완료를 선언하지 않는다.
- 검증 후 변경이 생기면 이전 증거를 무효화하고 최종 커밋에서 2장 검증 명령을 재실행한다.

## 5. 사용자 결정·차단 요약

값 자체는 2026-12-26 수락된 경우 `docs/prd/M2-decision-record.md`에 적고, 이 문서와 `M2-issue-map.md`는 상태·영향 이슈만 연결한다. 아직 수락되지 않은 항목은 값 창작 없이 대기로 둔다.

| 결정·차단 항목 | 원문 | 영향 이슈 | 상태 |
|---|---|---|---|
| 번들 ID·applicationId 체계(D1), DB 파일명(D2), 감사 로그 경로(D3), 내부 식별자 노출(D4), 빌드 서명 설정 이름(D5) | PRD-rest 부록 E, `M2-decision-record.md` | M2-05, M2-06, M2-07, M2-08, M2-10 | **수락(2026-12-26); rename gate 전면 집행(2026-12-27)**: D1/D4 전면 Rete 전환, D2/D3 구현, D5 단일 Rete 이름. legacy 예외·별칭 없음. 최종 검증·CI pending |
| 업데이트 자산명 템플릿·채널(D6) | PRD-1 0장 G2, 부록 E/F, M4 설계 4장 | M2-09 | **수락(2026-12-26), 전면 Rete 집행(2026-12-27)**: canonical `Rete_{version}_{profile}_{target}`·`Rete-update.json`·`rete-update-v1`만 사용; legacy 별칭 없음. 릴리스 산출물 증거 M2-09 잔여 |
| 코드 서명 인증서 소유자(P4: 제작사, 고객사 브랜드 서명 허용), 앱 스토어 계정 주체(P5: 제작사 기본, 화이트라벨 고객사 계정 옵션) | PRD-rest 20장, M4 설계 7장 | M2-10 | **수락(2026-12-26)**; Apple 자격 증명·팀 ID·export method·App Store 제출은 외부 대기(§7.4) |
| Apple 자격 증명·팀 ID·export method, 상표·스토어 확인 완료 | PRD-rest 20장, PRD-1 0장 1항, M4 설계 7장 | M2-06, M2-10 | **대기/유예**: Apple 자격 증명 외부 제공 대기; 상표·스토어 확인은 사용자가 아직 고려하지 않아 2026-12-27 사용자 지시로 유예(deferral/waiver, 확인·clearance 아님)(§7.4) |
| M1 #35 scope 결정(A안), M1 게이트 통과(`M1-gate-report.md` M1 완료) | PRD-rest 20장, PRD-3 15·16장, #35, `M2-decision-record.md` D35 | M2-01, M2-02, M2-04, M2-08 | **수락·M1 완료(2026-12-26)**; 프로덕션 승인 서버는 별도 후속, M2-01 `clipboard.files` 보고서 완료(2026-12-26) |
| PRD-rest 12·13·14·17·19장 M2 범위 내용, 패키징 대상 플랫폼·포맷·설치 범위, 패키지 아이콘·설치 문구, 프로필 단계 M2 선언 시점 | PRD-rest 12·13·14·17·19장, PRD-1 7장 | M2-E01, M2-08, M2-11 | **장 작성 완료(2026-12-27)**; 패키징 대상·아이콘/문구·프로필 단계 M2 선언 시점은 **대기**(`M2-decision-record.md` §7.4) |
| 웹 콘솔 Controller Web 표기 미확인 항목(`media.mic`·`media.camera`·`input.gamepad`·`app.remote`·`session.direct`)의 실제 동작 확인; 확인 전 PRD-1 7장 61종 표 불변(P9) | PRD-rest 20장, `M2-decision-record.md` | M2-E01, M2-02, M2-04 | **정책 수락(2026-12-26)**: 61종 표 유지, M2-04에서 검증(검증 완료 전 표 불변) |
| 화이트라벨 지원 플랫폼 범위(P3: 데스크톱 Windows·macOS·Linux full/controller 우선, 모바일 후속) | PRD-rest 20장, 부록 F, `M2-decision-record.md` | M2-E01, M2-05, M2-08 (M4 #33 조정) | **수락(2026-12-26)** |
| wire/persisted·파생 도메인 전면 치환(D4) | PRD-1 0장 1항, `scripts/ci/check_rename_readiness.py`, `M2-decision-record.md` | M2-06, M2-07 | **수락·전면 집행(2026-12-26/27)**: wire·persisted·OS·env·도메인을 모두 Rete 이름으로 전면 치환; 동결 예외·이중 수용 없음 |
| 상표·스토어 확인 완료 | PRD-1 0장 1항 | M2-06 | **유예(2026-12-27 사용자 지시)**: "아직 생각하고 있지도 않음"; 확인·증거 미제출, clearance 아님, 후속 항목 |
| UI zh 리소스 포함 여부·로케일 분리 시점(P13) | 부록 E, PRD-3 16장, #39, `M2-decision-record.md` | M2-06(#39 비차단) | **수락(2026-12-26)**: 소유자 Main, M2와 병렬·비차단 |
| 매니페스트 서명 필드 형식·서명 대상·검증 실패 처리·서명 키 운용 | PRD-1 7장 소비자 없는 필드 표 | M2-03 | **대기**(기술 errata 필요; `M2-decision-record.md` §7.4) |
| 사용자 데이터 삭제 UX 문구·정책, 다운그레이드 시 읽기 전용/백업 후 초기화 선택이 필요한 모듈 | PRD-1 7장 `data_retention`·`migration` | M2-03 | **대기**(`M2-decision-record.md` §7.4; 현재 `KeepOnDisable`·`migration=None` 임시) |
| 서명 대상 프로필·플랫폼 범위 | PRD-3 16장 M2 게이트, M2-10 | M2-10 | **대기**(P3 데스크톱 우선과 정합 확인; `M2-decision-record.md` §7.4) |
| M2 관련 기존 이슈 조정(#33·#37·#39·#35) | M0-issue-map, 이 문서 6장 | M2-05, M2-06, M2-09, M2-11 | 결정 수락·조정 계속(#33·#37·#39 열림 유지) |

## 6. 기존 이슈 관계 요약

- **#35 (M1 원격 승인 채널, 문서상 scope 수락)**: A안(설정된 외부 endpoint + `ApprovalTransport` + fixture; 프로덕션 서버·HTTP binding은 M1 범위 밖 별도 후속)이 2026-12-26 사용자 수락으로 scope 차단이 해소됐고 `docs/prd/M1-gate-report.md`는 M1 완료를 기록한다. PRD-rest 20장·appendix E 결정 행은 갱신됐다. 프로덕션 승인 서버는 미구현 후속이며, GitHub 이슈 상태는 이 문서가 수정하지 않는다. M2-01 `clipboard.files` 검증 보고서와 M2-E01 PRD-rest 12·13·14·17·19장은 2026-12-27 기준 작성·완료됐고, 남은 M2 진입·완료 차단은 사용자 결정 대기 값·상표·스토어·외부 자격 증명이다.
- **#33 (M4 상품 토큰·화이트라벨, 열림)**: W3 기본판 `client/build-identity.json`, W4/W14 모바일·web base/plan 배선은 완료됐고, W4가 2026-12-26 식별자 단일 출처 검사기를 canonical CI gate denominator(14개)로 승격했으며, M2-05가 남은 `BASE_*` 동기화·서버/설치/서명 배선·소유권 공백을 완성한다. M2-06·M2-07·M2-09가 도메인·토큰·자산 스키마를 조정한다. 2026-12-26 결정 P1(조직 단위 우선), P2(화이트라벨 토큰 없는 빌드 라이선스), P3(데스크톱 우선), P7(브랜드 키 분리·제작사 보관), P8(호스팅 발급 보류·로컬 발급 도구·수동/오프라인 배포), P10(T16 보류)이 수락됐다. M2는 #33을 닫지 않으며 호스팅 발급·테마 UI·브랜드별 릴리스 잡은 M4에 남긴다.
- **#37 (M0-R3 errata, 열림)**: R3-M5의 "업데이트 자산명 프로필 ID(M2)" 항목 소유자는 M2-09(#50)이며, "출하 0건 게이트(M1)" 미배정 항목은 M2-01(#42)·M2-08(#49) 증거와 연결한다. R3-M1·R3-M8·R3-M9 잔여는 #37 소유로 유지한다. 2026-12-27 M2-E01 확인 기준 정확한 상태는 `M2-decision-record.md` §8과 같다: **R3-M8 미해소** — `crates/rete-module/src/assembly/mod.rs`의 `PolicyResultInput`은 `audiences`·`stale`만 갖고 provenance 필드가 없으며 PRD-3 형식 동결표 번들 필드 전수 대조표도 없어 설계 결정이 필요하고 M2-03/M2-04 범위 밖이다. **R3-M9 미해소(역사 수치 유지)** — `M0-issues.md` 0장·3장의 수치 병기는 반영됐으나 이슈 크기·총량 재추정은 수행되지 않았다. #37은 M2가 대신 닫지 않는다.
- **#39 (중국어 제거 병행 트랙, 열림)**: 별도 트랙, 소유자 Main, M2 게이트 비차단(2026-12-26 P13 수락). zh 리소스·zh-CN 문서 이름도 전면 Rete 치환됐고 로케일 분리 시점만 조정한다. `docs/building.zh-CN.md`는 W3 이후 오래된 상태로 남아 있다(문자열 가드 기준선 유지용; 중국어 추가 금지).
- **#32·#34·#36 (M1 완료)**: M2-01의 M1 게이트 입력, M2-03 감사 저장·M2-04 정책/감사/session 계약 입력. **#9·#10 (E-05·E-06 완료)**: M1 형식 입력.
- **#38 (M0 Epic)**: M0-issue-map의 지연·연기 추적에서 M2 몫을 이 문서가 이어받는다. M0 Epic은 M0 인덱스 전용으로 두고 M2 Epic은 별도 생성했다(#40, `M2-issue-map.md`).
