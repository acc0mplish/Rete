# M2 결정 기록 (수락 2026-12-26; rename gate 집행 2026-12-27)

- 사용자 지시(2026-12-26): "#35 A안 수락, 나머지 권장안대로 진행해"
- 사용자 지시(2026-12-27): "개명 rrgo" — M2 rename gate 집행 지시. 같은 날 사용자는
  상표·스토어를 "아직 생각하고 있지도 않음"이라고 밝혀 상표·스토어 확인을
  사용자 지시로 유예(deferral/waiver)했다. 이는 법적 clearance나 상표·스토어
  확인 완료를 뜻하지 않는다.
- 사용자 지시(2026-12-27): **"레거시 유지 필요없음 다바꿔"** — 같은 날 앞선
  legacy 유지 결정(D1 앱 ID·컨테이너, D4 동결 wire/persisted·persisted OS,
  D5 fallback alias, D6 legacy 자산·매니페스트 이중 수용)을 대체한다. 이 지시에
  따라 모든 legacy 식별자·호환 별칭·fallback·이중 수용·허용 목록을 제거하고
  전면 치환했다.
- 상태: **수락됨(accepted, 2026-12-26); rename gate 전면 집행됨(2026-12-27)**.
  이 문서는 사용자가 수락한 결정과 2026-12-27 전면 치환 후 구현 상태를 기록한다.
  2026-12-27 기준 모든 코드·문서·wire·persisted·OS·빌드·업데이트 식별자는
  `rete-*`/`Rete` 단일 이름이며 legacy 예외·별칭·이중 수용·fallback은 없다.
  상세 집행 표·증거는 `docs/prd/M2-06-rename-gate-report.md`에 기록한다.
  rename gate 이후 CI 검증은 아직 완료되지 않았으므로 이 문서는 CI green을
  주장하지 않는다.
- 기준 스냅샷: `165daa0` (M1-gate-report 최신 CI 증거 기준) 이후 문서 결정.
  CI 실행 `51929584049`는 스냅샷 `165daa0` 기준 green이며 이 결정 기록의
  역사 스냅샷이다. 2026-12-27 rename gate 집행 커밋의 CI 증거는 아직 pending이다.
- 원본 결정 후보: `docs/prd/M2-preconditions.md` 2.1-2.6·3장, `docs/prd/M2-migration-design.md`
  D-MIG-1..D-MIG-6, `docs/prd/M1-approval-org-server-decision.md`,
  `docs/prd/M4-entitlement-design.md` 7장, `docs/prd/PRD-rest-categories.md`
  부록 E·F·18장·20장.
- 이 문서는 GitHub 이슈 본문·상태를 수정하지 않는다. 이슈 #35의 문서상 scope
  수락과 GitHub 이슈 닫힘 상태는 구분한다.

## 0. 수락 결정 요약

| ID | 결정 항목 | 선택 | 상태 | 소유자 |
|---|---|---|---|---|
| D35 | M1 원격 승인 조직 서버 실체 (#35) | A: 설정된 외부 endpoint + `ApprovalTransport` + fixture, M1에 호스팅 프로덕션 서버/HTTP binding 없음 | 수락 | User(제품) / Main·M1 구현 소유 |
| D1 | 앱·번들·application ID 체계 | 2026-12-27 전면 치환: `app.rete.*`, `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete`, iOS 공유 디렉터리 `Rete` (초기 legacy 유지안은 대체됨) | 수락·집행 | User(제품·스토어) / Tech(M2-05, M2-06, M2-07) |
| D2 | 서버 DB 파일명 | `rete.db` 기본, `RETE_DB` override, 충돌 fail-closed; legacy 파일명·환경 변수 fallback 없음 | 수락·집행 | User(제품) / Tech·Ops(M2-07) |
| D3 | 감사 로그·grant 경로 | 기본 `rete` 경로, 해시 체인·grant·권한 보존, 충돌 fail-closed; legacy 경로 fallback 없음 | 수락·집행 | User(보안) / Tech(M2-07) |
| D4 | 내부 식별자·wire·persisted 분류 | 2026-12-27 전면 치환: wire·persisted 동결 예외 없이 모든 식별자를 `rete-*`/`Rete`로 교체 (초기 hybrid C는 대체됨) | 수락·집행 | Tech(M2-05, M2-06, M2-07) |
| D5 | 빌드 서명 설정 이름 | 2026-12-27 전면 치환: `rete.*`/`RETE_*` 단일 이름, legacy fallback 없음, 키·인증서 자료 불변 | 수락·집행 | User(서명 소유자) / Release·Tech(M2-05, M2-06, M2-10) |
| D6 | 업데이트 자산·프로필 규칙 | 2026-12-27 전면 치환: canonical `Rete_{version}_{profile}_{target}`, `Rete-update.json`, `rete-update-v1`; legacy 별칭·이중 수용 없음 | 수락·집행 | User(제품·배포) / Release·Tech(M2-09) |
| D7 | lifecycle hook seed 선언 | A: M1 dispatch·host 배선으로 M1 충분, 실제 seed 선언은 handler가 생기는 M2-03에서 | 수락 | User(제품) / Tech(M2-01, M2-03) |
| P1 | 가격·판매 단위 | 조직 단위 우선 | 수락 | User(제품) |
| P2 | 화이트라벨 브랜드 유지 | 빌드에 포함된 브랜드 설정(빌드 라이선스), 런타임 토큰 없음 | 수락 | User(제품) |
| P3 | M4 `ui.branding`·화이트라벨 대상 플랫폼 | 데스크톱 Windows·macOS·Linux, `full`·`controller` 프로필 우선, 모바일은 후속 | 수락 | User(제품) / Tech(M4) |
| P4 | 코드 서명 인증서 소유자 | 제작사 소유, 고객사 브랜드 서명 허용 | 수락 | User(사업·법무) / Release(M2-10) |
| P5 | 앱 스토어 등록 계정 주체 | 제작사 기본, 화이트라벨 고객사 계정 옵션 허용 | 수락 | User(사업·스토어) / Release(M2-10) |
| P6 | 보안 업데이트 지원 기한·종료 처리 | 최소 지원 기간 + 1개 메이저 업데이트 채널·키 폐기 절차 | 수락 | User(제품) / Release |
| P7 | 브랜드 업데이트 서명 키 | 브랜드별 분리, 릴리스 시크릿 보관, 제작사가 보관 책임 | 수락 | User(제품) / Release(M4) |
| P8 | 상품 토큰 발급·배포 | 호스팅 발급 보류; M4 로컬 발급 도구 + 수동·오프라인 토큰 배포 | 수락 | User(제품) / Tech(M4) |
| P9 | 웹 콘솔 Controller Web 미확인 항목 | PRD-1 7장 61종 표 유지, M2-04에서 검증 | 수락 | Tech(M2-04) / User(확인 결과) |
| P10 | 상품 토큰 복제 방지(T16) | 조직 토큰 사용 + 선택적 기기 바인딩은 후속; 엄격한 복제 방지는 M4 요구에서 보류 | 수락 | User(제품) / Tech(M4) |
| P11 | T3 페어링 IK 재생 완화 | 현재 5분 거부 + 세션 연속성 유지 | 수락 | User(보안) / Tech |
| P12 | N7 데스크톱 terminal 하위 세션 | M1·M2 범위 밖 | 수락 | User(제품) |
| P13 | 중국어 제거 트랙(#39) | 소유자 Main, M2와 병렬·비차단 | 수락 | Main |

## 1. D35: M1 원격 승인 조직 서버 실체 (#35)

- **선택: A.** M1 조직 서버 실체는 호출자가 설정한 외부 endpoint를
  `ApprovalTransport` 포트로 접근하는 경계이며, 결정적 fixture(double)로
  검증한다. M1에는 호스팅 또는 자체 호스팅 프로덕션 승인 서버 프로세스,
  구체적 HTTP/RPC/relay/socket binding, 등록 응답 바이트, issuer/온보딩
  운영 흐름을 넣지 않는다.
- **#35 scope 수락.** `docs/prd/M1-approval-org-server-decision.md`의 A안
  범위를 수락하고 #35 scope blocker를 해소한다. 프로덕션 서버와 HTTP binding은
  별도 후속 이슈로 추적하며, 이 결정은 프로덕션 서버가 구현됐다고 주장하지
  않는다.
- **미결 질문 6장의 보수적 기본값 수락(2026-12-26):**
  1. M1 scope 축소(A) 수락. 프로덕션 서버/HTTP binding은 별도 후속 이슈.
  2. M1 파일럿 endpoint는 호출자 또는 pilot 전용 사전 구성 설정으로 공급한다.
     M1에서 새 UI나 새 transport를 추가하지 않는다.
  3. 현재의 fail-closed 등록 재시도 정책(등록 transport 실패 시 즉시 실패)을
     M1 파일럿에 대해 수락한다.
  4. M1은 transport 수용(`Result<(), TransportError>`) 이상의 등록 응답
     바이트를 요구하지 않는다.
  5. M1 신원은 fixture/사전 프로비저닝 조직 ID·호스트 등록 키·조직 핀·조직
     키를 사용한다(라이브 기기 등록·온보딩 없음).
  6. PRD-1 6장 서명 대상 정정: 9원소 등록 payload는 서명 원소를 제외한 **앞
     8원소**(서명 전 모든 원소)를 서명한다. 4원소 폴링 인증 payload는 앞
     3원소를 서명한다. PRD-1 6장에 erratum을 반영한다.
  7. 하나의 `RemoteApprovalChannel` 인스턴스는 하나의 조직에 scope하고, 다중
     조직 호스트는 조직별 채널을 하나씩 둔다.
  8. M1 파일럿은 fixture 제공 관리자 인증서·폐기 목록을 사용한다. 관리자
     인증서 발급·폐기 목록 배포의 운영 소유자는 M1 범위 밖 후속으로 둔다.
- **근거·영향:** M1 게이트는 픽스처 기반 검증임을 명시하고, 호스트 측 프로토콜·
  검증 코어·grant 단일 소비 위임은 이미 `rete-approval`(게이트 전 `rete-approval`)에 구현돼 있다.
  조직 서버 등록·승인 운영 자동화는 범위 밖으로 남는다.
- **구현 상태:** M1 범위는 수락·완료 판정(M1-gate-report 2026-12-26). 프로덕션
  승인 서버/HTTP binding은 미구현 후속 항목이다.

## 2. 개명·데이터 이주 결정 (D1-D6)

2026-12-27 사용자 지시 "레거시 유지 필요없음 다바꿔"가 앞선 legacy 유지 결정을
대체한다. 아래 D1-D6은 전면 치환 후 상태를 기록하며 legacy 식별자·호환 별칭·
fallback·이중 수용·허용 목록은 남기지 않는다.

### D1. 앱·번들·application ID 체계 — 전면 전환

- **결정(2026-12-27 전면 치환, 초기 legacy 유지안 대체):** 앱·번들·application
  ID 체계를 `app.rete.client`, `app.rete.android`, `app.rete.ios`,
  `app.rete.ios.broadcast`, `app.rete.ios.tests`로 전환한다. App Group은
  `group.app.rete.ios`, URL scheme은 `rete`, 기본 `data_path`는 `rete`,
  iOS 공유 하위 디렉터리는 `Rete`다. legacy 앱 ID·컨테이너 별칭은 유지하지
  않는다.
- **근거·영향:** 데스크톱 업데이트 신원(`BUNDLE_ID`), macOS TCC·권한·Core Audio
  UID, Android 패키지·업데이트 receiver, iOS App Group·확장 공유·URL 처리,
  저장 컨테이너 경로가 모두 Rete 신원으로 통일된다. 패키지 데이터는
  `app.rete.*`/`rete` 경로를 기준으로 하며 legacy 컨테이너 호환 읽기는 두지
  않는다.
- **구현 상태(2026-12-27 갱신):** **전면 집행 완료.** 표시 이름·내부 코드
  이름뿐 아니라 앱·번들·application ID, App Group, URL scheme, `data_path`,
  iOS 공유 디렉터리, Android namespace/package 경로와 `BASE_*`·validator·테스트를
  모두 Rete 이름으로 치환했다. legacy 예외·컨테이너 별칭은 없으며 플랫폼
  산출물 검증은 M2-07이 담당한다.
- **소유자:** User(제품·스토어), Tech(M2-05/M2-06/M2-07).

### D2. 서버 DB 파일명 — `rete.db`

- **결정(2026-12-27 전면 치환):** 서버 DB 기본 파일명은 `rete.db` 하나이며
  환경 변수는 `RETE_DB`만 사용한다. `rete.db`와 다른 파일명이 동시에 있거나
  열 수 없으면 추측하지 않고 fail-closed로 종료한다. legacy 파일명 자동
  이주·fallback은 두지 않는다. 서버 키, 고정 코드·폐기 코드, `prev_hash`,
  `user_version` 의미, WAL 커밋 내용은 보존한다.
- **근거·영향:** 새 DB를 조용히 만들면 서버 키와 코드 바인딩이 사라진다.
  충돌 시 fail-closed와 백업·롤백 절차가 필요하다. 명시적 경로 이동을 위한
  운영 도구 `--migrate-db <SOURCE> <TARGET>`와 `RETE_DB_MIGRATE_FROM`은
  남기되 자동 legacy fallback이나 이름 별칭은 없다.
- **구현 상태(2026-12-27 갱신):** **구현됨.** 기본 `rete.db`, `RETE_DB`
  override, 충돌 fail-closed가 서버와 테스트에 반영돼 있다. rollback·Docker
  절차와 최종 CI·플랫폼 증거는 M2-07/M2-11에서 확인한다(CI pending).
- **소유자:** User(제품), Tech·Ops(M2-07).

### D3. 감사 로그·grant 경로 — `rete`

- **결정(2026-12-27 전면 치환):** 감사 로그·grant ledger 경로는 `rete`
  디렉터리 하나다(`%ProgramData%\rete\audit.log`,
  `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`,
  사용자 프로필별 OS 데이터 디렉터리 하위 `rete/audit.log`).
  `audit.log`·`grants.log`를 한 단위로 취급하고 바이트·해시 체인·grant
  소비/취소 상태·권한을 보존하며, 충돌 시 fail-closed다. `audit.lock`은
  이주 데이터로 복사하지 않는다. legacy 경로 fallback·이중 수용은 없다.
- **근거·영향:** 새 체인을 시작하면 기존 감사 이력과 grant 일회성이 깨진다.
  위험 모듈은 감사 불가 시 fail-closed이므로 경로·권한 실패는
  `audit_unavailable`로 이어진다. 명시적 경로 이동 도구 `rete-audit-migrate`는
  남기되 자동 legacy 경로 fallback은 없다.
- **구현 상태(2026-12-27 갱신):** **구현됨.** 기본 `rete` 경로와 해시 체인·
  grants·권한 보존, 충돌 fail-closed가 감사 모듈과 테스트에 반영돼 있다.
  Windows ACL·rollback·최종 CI 증거는 M2-07/M2-11에서 확인한다(CI pending).
  PRD-3 11장과 형식 동결표의 경로 문구도 `rete` 기준으로 갱신했다.
- **소유자:** User(보안), Tech(M2-07).

### D4. 내부 식별자 — 전면 치환

- **결정(2026-12-27 전면 치환, 초기 hybrid C 대체):** wire·persisted·OS·
  process-local·test-only를 구분하지 않고 모든 식별자를 Rete 이름으로 치환한다.
  - wire: ALPN `rete/1`, direct ALPN `rete-direct/1`, Noise prologue
    `rete e2e 9`, 페어링 prefix `rete pairing 9`, PAKE identity
    `rete controller`/`rete host`, session key labels `rete control datagram`,
    `rete control`, `rete video`, `rete bulk`, `rete files`, `rete audio`,
    safety-code `rete safety code`.
  - persisted DPAPI entropy: `rete control code secret v1`,
    `rete saved device code v1`, `rete host identity v1`,
    `rete pairing code v1`, `rete console identity v1`.
  - process-local/test: `rete-clipfiles`, `rete-virtual-display`,
    `rete-privacy-input`, `rete-mic`, `rete-truecolor`, `rete-begin`,
    `rete-done`, `rete.single-instance.*`, `Local\Rete.*`/`Global\Rete.*`.
  - persisted OS: Windows service·display·registry·VDD(`Rete`, `rete.exe`,
    `ROOT\RETEVIRTUALDISPLAY\0000`, `SOFTWARE\Rete\VirtualDisplay`,
    `%ProgramData%\Rete\VirtualDisplay`, pipes·firewall·privacy image),
    macOS helper `app.rete.awdl`·bundle ID `app.rete.client`·device product
    `Rete Microphone`/`Rete Camera`/`Rete Screen`·crash prefix
    `rete_*.plist`·`TERM_PROGRAM=Rete`, Linux `/usr/bin/rete`·config
    `~/.config/rete`·FUSE `rete-clip`/FSName `rete`; `rete-virtual-display`.
- **근거·영향:** 2026-12-27 사용자 지시로 legacy 호환을 유지하지 않으므로
  wire·persisted 값을 포함한 모든 식별자를 같은 이름으로 통일한다. 구버전과
  혼합 실행·legacy 저장 데이터 복호화 호환은 보장하지 않으며 모든 소비자와
  테스트를 함께 갱신한다.
- **구현 상태(2026-12-27 갱신):** **전면 집행 완료.** wire·persisted·OS·
  process-local·test 이름을 모두 `rete-*`/`Rete`로 치환했고 동결 예외·legacy
  허용 목록·이중 수용은 없다. upgrade/uninstall·artifact 검증과 최종 CI는
  M2-06/M2-07에서 확인한다.
- **소유자:** Tech(M2-05/M2-06/M2-07).

### D5. 빌드 서명 설정 이름 — `rete.*`/`RETE_*`

- **결정(2026-12-27 전면 치환):** Gradle·환경 설정 이름은 `rete.*`/`RETE_*`
  단일 이름만 사용한다. legacy fallback·병행 수용은 두지 않는다. 키 자료와 인증서 자료는 값·소유를 옮기지 않는다.
- **근거·영향:** 기존 Android `applicationId`와 업데이트 서명 연속성을 위해
  keystore/key를 바꾸지 않는다. CI 변수·시크릿·로컬 빌드를 새 이름으로
  전환하며 fallback은 유지하지 않는다. 인증서 소유자는 P4 결정(제작사,
  고객사 브랜드 서명 허용)을 따르며 키 자료는 저장소·문서에 두지 않는다.
- **구현 상태(2026-12-27 갱신):** **전면 치환 완료.** Gradle·환경·업데이트
  서명 스크립트·release CI가 `rete.*`/`RETE_*`를 사용한다. legacy fallback은
  제거됐다. 키·인증서 자료와 소유는 불변이다. 최종 빌드 서명·공증·CI 증거는
  M2-10/M2-11에서 확인한다(CI pending).
- **소유자:** User(서명 소유자), Release·Tech(M2-05/M2-06/M2-10).

### D6. 업데이트 자산·프로필 규칙 — `Rete_*`

- **결정(2026-12-27 전면 치환):** 프로필을 포함한 canonical 자산명
  `Rete_{version}_{profile}_{target}`만 사용한다. `full` 프로필 자산은
  `Rete_{version}_full_{target}`이며 profile-less legacy 별칭은 없다.
  매니페스트 파일명은 `Rete-update.json`, 형식 문자열은 `rete-update-v1`
  하나다. 설정은 `RETE_UPDATE_REPO`/Gradle `rete.update*`를 사용하며 legacy
  자산·매니페스트·형식 이중 수용은 없다. 다른 프로필 자산으로의 대체는
  허용하지 않는다.
- **근거·영향:** 프로필 ID가 없으면 같은 태그에서 프로필 간 자산 덮어쓰기가
  생긴다. 전면 치환 후에는 모든 클라이언트·서명·체크섬·매니페스트가 Rete
  자산군 하나만 사용한다.
- **구현 상태(2026-12-27 갱신):** **Rete 자산 전면 집행.** canonical 자산
  템플릿, `Rete-update.json`, `rete-update-v1`, `RETE_UPDATE_*`/Gradle
  `rete.update*`를 사용하며 legacy 별칭·이중 수용은 없다. 최종 릴리스 증거는
  M2-09/M2-11에서 확인한다(CI pending).
- **소유자:** User(제품·배포), Release·Tech(M2-09).

## 3. D7: lifecycle hook seed 선언 — A

- **선택: A.** M1의 `OnEnable`·`OnDisable`·`OnPolicyDeny` pure dispatch와 host
  연결(모듈 토글·정책 deny 경로, sink panic 격리)로 M1 요구를 충족한 것으로
  수락한다. 61종 seed manifest의 `lifecycle_hooks`는 M1에서 빈 목록을 유지하며,
  실제 seed 선언은 소비 handler가 존재하는 M2-03에서 수행한다.
- **근거·영향:** M1 시점에 실제 handler가 없는 hook을 seed에 선언하지 않는다.
  현재 프로덕션 dispatch invocation은 0건이며, 이는 결정에 따른 상태다.
  M2-03은 실제 소비자에 맞춰 seed 선언과 프로덕션 invocation 통합 테스트를
  추가한다.
- **구현 상태:** M1 결정 완료·dispatch/host 배선 존재. seed 선언과 프로덕션
  invocation은 미구현(M2-03 입력).
- **소유자:** User(제품), Tech(M2-01/M2-03).

## 4. 제품 결정 (P1-P13)

- **P1 가격·판매 단위:** 조직 단위 판매를 우선한다. 화이트라벨 빌드 판매
  단위도 이 원칙을 따른다(세부 가격표는 제품 문서에서 정한다).
- **P2 화이트라벨 브랜드 유지:** 화이트라벨 빌드는 빌드에 포함된 브랜드
  설정을 기본값으로 사용하며 런타임 토큰 검사가 없다(빌드 라이선스). 부록 F의
  토큰 없는 브랜드 유지 질문은 이 결정으로 해소한다.
- **P3 M4 `ui.branding`·화이트라벨 대상 플랫폼:** 데스크톱 Windows·macOS·Linux의
  `full`·`controller` 프로필을 우선 지원하고 모바일은 후속 단계로 둔다.
  기존 W4/W14 Android/iOS/web plan 배선은 유지하되 M4 우선 출하 범위는
  데스크톱이다.
- **P4 코드 서명 인증서 소유자:** 제작사가 소유한다. 고객사 브랜드 서명을
  허용하되 키 자료는 저장소·문서에 두지 않는다. Apple Developer 자격 증명·
  팀 ID·프로비저닝 시크릿은 외부 제공 항목으로 남는다.
- **P5 앱 스토어 등록 계정 주체:** 제작사 계정을 기본으로 하며, 화이트라벨
  고객사 계정 사용 옵션을 허용한다(브랜드별 계약에 따른다).
- **P6 보안 업데이트 지원 기한·종료 처리:** 최소 지원 기간을 두고, 1개 메이저
  업데이트 채널 유지와 서명 키 폐기 절차를 마련한다. 구체 기간 수치와 계약
  문구는 계약·릴리스 운영 문서에서 확정한다.
- **P7 브랜드 업데이트 서명 키:** 브랜드별로 서명 키를 분리하고 릴리스
  시크릿에 보관하며 제작사가 보관 책임을 진다. 고객사 서명 키는 저장소·문서에
  두지 않는다(부록 F·T28).
- **P8 상품 토큰 발급·배포:** 호스팅 발급·결제·계정 서비스는 보류한다. M4는
  로컬 발급 도구(`rete-entitlement-tool`)와 수동·오프라인 토큰 파일 배포를
  사용한다. 호스팅 서비스는 구현됐다고 주장하지 않는다.
- **P9 웹 콘솔 Controller Web 미확인 항목:** `media.mic`·`media.camera`·
  `input.gamepad`·`app.remote`·`session.direct`의 미확인 항목은 확인 전까지
  PRD-1 7장 61종 표를 바꾸지 않고 M2-04에서 검증한다. 결정은 표 불변·검증
  이관이며 검증 완료를 주장하지 않는다.
- **P10 상품 토큰 복제 방지(T16):** 조직 토큰을 사용하고 선택적 기기 바인딩은
  후속으로 둔다. 엄격한 복제 방지는 M4 요구에서 보류하며, 영향은 테마 범위에
  한정된다.
- **P11 T3 페어링 IK 재생 완화:** 현재의 5분 거부 규칙과 세션 연속성을
  유지한다. 별도 완화 방식 도입은 이 결정 범위 밖이다.
- **P12 N7 데스크톱 terminal 하위 세션:** M1·M2 범위 밖으로 둔다.
- **P13 중국어 제거 트랙(#39):** 소유자 Main, M2와 병렬 진행하며 M2 게이트를
  차단하지 않는다. 2026-12-27 전면 치환에서 en·ko·zh 리소스와 zh-CN 문서도
  Rete 이름으로 치환했으며 로케일 분리는 #39와 조정한다.

## 5. 아직 확인·결정이 남은 항목 (수락과 분리)

- **상표·스토어 확인(사용자 소유, 근거 미제출):** `Rete` 상표·시각 자산·기존
  스토어 목록 이전/신규·스토어 메타데이터 확인은 아직 사용자 확인·증거가
  없다. 이 결정 기록은 상표·스토어를 검증했거나 법적 결론을 내리지 않는다.
  사용자는 2026-12-27 `개명 rrgo`를 지시하며 상표·스토어는 "아직 생각하고
  있지도 않음"이라고 밝혔다. 따라서 상표·스토어 확인은 rename gate의 선행
  조건에서 사용자 지시로 유예(deferral/waiver)되었고, rename gate는 2026-12-27
  집행되었다. 잔여 위험(상표·스토어 미확인)은 `M2-06-rename-gate-report.md`에
  기록하며, 법적 clearance를 주장하지 않는다.
- **외부 자격 증명:** Apple Developer Team ID·인증서·프로비저닝 시크릿·notary
  자격 증명, iOS export method·App Store 제출 여부는 외부 제공 대기다.
- **PRD-rest 12·13·17·19장과 M2-E01 잔여 errata:** 아직 작성 전이다.
- **매니페스트 서명 필드 형식·서명 키 운용:** M2-03/M2-E01 errata 결정이
  남아 있다.
- **PRD-rest 20장의 나머지 열린 항목:** 릴레이 접속 분당 상한 상향 조건,
  경계 애매 4건 식별자·소유 모듈, T1 메타데이터 누수 padding·cover traffic
  도입 여부는 이번 수락에 포함되지 않아 미결로 남는다.
- **M4 `OnEntitlementExpire` runtime wiring:** pure dispatch와 테스트는
  존재하지만 seed `ui.branding` hook 선언·runtime 소비는 M4 클라이언트 통합
  항목으로 남는다.
- **프로덕션 승인 서버/HTTP binding:** #35 A 수락에 따라 별도 후속 이슈다.

## 6. 구현 추적과 검증 상태

- 이 문서는 결정·문서 정합 기록이며, 2026-12-27 rename gate 전면 치환 후에는
  모든 식별자가 Rete 이름임을 기록한다. CI green이나 전체 코드 구현 완료를
  주장하지 않는다.
- 관련 M2 이슈 상태는 `docs/prd/M2-issues.md`, `docs/prd/M2-issue-map.md`에
  반영한다. 코드 이슈는 실제 구현·검증 전까지 완료로 표시하지 않는다.
- `docs/prd/M2-migration-design.md`는 이 결정을 반영해 ACCEPTED/전면 집행됨
  상태와 모든 식별자의 Rete 이름 전환을 기록한다.
- `docs/prd/M2-06-rename-gate-report.md`가 부록 E 행별 전면 치환 결과, 사용자
  상표·스토어 유예, 검증 명령·CI 상태를 기록한다.
- `scripts/ci/check_rename_readiness.py` preflight는 이 결정 기록 반영 후
  부록 E 미결 결정 0건을 보고한다. 이는 preflight/informational이며 2026-12-27
  전면 치환 결과 문서에 legacy 식별자 잔존은 없다.
