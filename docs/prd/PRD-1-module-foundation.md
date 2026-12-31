# PRD-1: Rete 모듈 기반 (인벤토리·아키텍처·판정·매니페스트)

- 정본: 이 저장소의 PRD-1·2·3과 PRD-rest-categories.md. PRD-modularization.md(Draft 2.0, 2026-12-22 분리)는 유실로 처리한다(2026-12-23).
- 게이트 결정 G1~G8 유지. 개명은 2026-12-27 리브랜딩 게이트에서 Rete로 전면 수행했다(사용자 지시 `개명 rrgo`; 상표·스토어 확인은 사용자 지시로 유예). wire·persisted·OS·빌드·업데이트 식별자를 모두 legacy 예외 없이 Rete 이름으로 치환했다.

교차 참조 대상 (정본). 이 문서의 장·부록 번호 참조는 아래 표의 이 저장소 문서를 가리킨다. PRD-modularization.md는 유실됐으므로 이 문서의 참조는 그 원문을 근거로 하지 않는다. 충돌 시 PRD-1·2·3이 우선하고, 요약·참조 문장은 그 원문에 맞춰 고친다.

| 참조 | 정본 파일 | 정본 절 |
|---|---|---|
| 8장 (capability·envelope·하위 세션), 부록 C·D·F·G·I | `PRD-2-protocol.md` | 해당 장·부록 |
| 9장 (신원·정책), 10장 (상품 판정), 11장 (감사), 15장 (파일럿 수명주기), 16장 (단계·게이트) | `PRD-3-policy-entitlement.md` | 해당 장 |
| 12장 (제품·패키징), 13장 (빌드·CI), 14장 (초기 모듈 카탈로그), 17장 (테스트), 18장 (보안 위협), 19장 (수용 기준), 20장 (열린 결정), 부록 A·B·E·F | `PRD-rest-categories.md` | 부록 E·F·18장·20장은 2026-12-23 재작성본(2026-12-26·27 결정 반영)이고, 12·13·14·17·19장은 2026-12-27 M2-E01이 M2 범위로 작성했다. 부록 A·B는 해당 단계에서 작성한다. 부록 H는 이 문서로 이관·동결됐다 |
| 모듈 인벤토리 전수 대조 | `INVENTORY.md` | 1~7절 (roles/platforms는 이 문서 7장 표가 원본) |

정본 교차 참조 검사 (동결):

- 검사 대상은 이 문서의 장·부록 참조(`N장`, `부록 X`, `PRD-N N장`, `PRD-rest N장`·`부록 X`, `INVENTORY N절`) 전수다.
- 방법은 참조된 정본 파일의 절 제목(`## N.`, `## 부록 X`, 하위 절 `### ...`)과 대조하는 것이다. 교차 참조 표에 등재된 정본 파일이 실재해야 한다. `해당 단계에서 작성` 또는 `2026-12-23 재작성`으로 표기된 절·부록은 실재 대조 대신 교차 참조 표 등재 여부로 대조한다(현재 `해당 단계에서 작성`은 부록 A·B만 남았고, 12·13·14·17·19장은 2026-12-27 작성분으로 실재 대조한다). 실재하는 절을 가리키지 않거나 표에 없는 정본 참조는 위반 1건이다.
- 체커 검사 항목화는 하지 않는다. `docs/prd/check_prd_consistency_v5.py`는 부록·교차 참조 링크를 검사하지 않으므로 v5 체커 항목으로 편입하지 않는다(M0-19가 v5 체커를 소유한다). 교차 참조·부록 검사의 원본은 별도 스크립트 `docs/prd/check_appendices.py`(W3 소유)다. 이 스크립트가 이 문서의 교차 참조 실재, 개명 교체 표(PRD-rest 부록 E) 참조 실재, 부록 H 변환 가능성, core.identity 자기 행, agent 시드 실재를 검사한다.
- 통과 기준은 미실재 참조 0건과 `python3 docs/prd/check_appendices.py` PASS다. 1건 이상이면 FAIL이며 WARN으로 낮추지 않는다.
- 음성 픽스처 테스트는 `docs/prd/tests/test_check_appendices.py`에 두며, 부록 H 행 위반·provisional 4행 누락·PRD-rest 부록 E 허공 참조가 각각 FAIL을 내는지 검사한다. 검사 명령은 `python3 -m unittest discover -s docs/prd/tests -v`다.

## 0. 결정 요약

1. **포크 확정(G1).** 이 포크가 제품이다. upstream 머지는 포기한다. 중국어 제거와 모듈화는 제품 트랙으로 진행하고, 제품명은 **Rete**로 확정한다(2026-12-21). 개명 교체 값은 `PRD-rest-categories.md` 부록 E(개명 교체 표)에 기록한다. 개명은 M2 패키징 전 **개명 게이트**로 한 번에 수행하며, 2026-12-27 사용자 지시(`개명 rrgo`)와 `레거시 유지 필요없음 다바꿔` 지시에 따라 게이트를 집행했다. 게이트 조건은 이 항에 동결한다: `PRD-rest-categories.md` 부록 E의 교체 대상 항목 완료와 상표·스토어 확인 완료다. 상표·스토어 확인은 아직 사용자 확인 증거가 없고 2026-12-27 사용자 지시로 유예(deferral/waiver)했으며 법적 clearance를 뜻하지 않는다(`M2-06-rename-gate-report.md`). M2 리브랜딩 전제: 식별자는 한곳의 빌드 설정에서만 읽는다(PRD-3 16장, 부록 F). 2026-12-27부터 모든 식별자는 `rete-*`/`Rete` 단일 이름을 쓰며 legacy 앱 ID·동결 wire 문자열·환경 변수 fallback·이중 수용 예외를 두지 않는다.
2. enable/disable은 하나의 스위치가 아니라 **5계층**이다: ①컴파일 포함 ②런타임 enable ③정책 허용 ④entitlement(`ui.branding` 상품 전용, 나머지는 항상 통과) ⑤capability 협상. 판정 결과는 `Deny(reason) | Pending(approval) | Allow(constraints)` 타입으로 표현한다.
3. **배포 모델(G2).** 기본 배포는 단일 full 바이너리이며 유료 잠금은 `ui.branding` 하나에만 건다(2026-12-23 결정). 컴파일 제거는 최소 권한·스토어 심사 프로필(controller/agent)에만 적용한다. 업데이트 자산명에 프로필 ID를 넣어 프로필 간 덮어쓰기를 막는다.
4. 프로토콜 코어 스키마는 feature로 쪼개지 않는다. 기존 모듈 variant는 유지하고, 신규 모듈만 **opaque bytes envelope**를 control/bulk 레인으로 보낸다(G6). 모르는 모듈·디코딩 실패는 세션을 죽이지 않고 모듈만 거부한다.
5. **과금 주체 구분(G4)은 쓰지 않는다.** 2026-12-23 결정으로 기능 60종은 무료이므로 호스트·컨트롤러·서버별 과금 주체를 두지 않는다. 호스트 최종 권한(P2)은 그대로다.
6. **정책 신원(G5).** 조직 정책은 등록된 관리형 호스트에만 서명된 정책 번들(단조 버전+만료)로 배포한다. 미등록 호스트는 로컬 정책만 적용한다. 사용자/세션 범위 정책은 계정 인증이 붙기 전까지 판정 입력에서 제외한다.
7. 보안 기본값(E2EE, 호스트 승인, 세션 표시, 긴급 중지, 로컬 감사 로그)은 어떤 경우에도 잠그지 않는다. 로컬 감사는 항상 켜짐·메타데이터만·30일 보존이 무료 기본값이다(G8). 조직 수집·검색·장기 보존(`audit.collect`)도 무료다(2026-12-23 결정).
8. MIT 클라이언트 잠금은 우회 가능하다. 그래서 보안 기능은 잠그지 않는다. 유료 가치는 브랜딩 테마 하나(`ui.branding`, 화이트라벨 빌드 포함)에 둔다(10번).
9. 파일럿은 **terminal(단독 세션 전용) + mic(세션 중간 토글)** 2종이다(G7).
10. **과금 결정(2026-12-23).** 기능 모듈 60종은 전부 무료다. 유료 상품은 브랜딩 테마 하나이며 제공 방식은 두 가지다. (a) 앱 안 테마(`ui.branding` 모듈, 4층 이용권 검사). (b) 화이트라벨 빌드(고객사별 설치 파일, 모듈이 아니며 런타임 검사가 없다). 이 결정은 DECISIONS-gate.md의 G2 '유료 모듈 entitlement 잠금'(잠금 대상은 `ui.branding` 하나로 한정), G4 전체(과금 주체 세 분류와 컨트롤러 미리보기), G8의 entitlement 절편과 'team 유료'(`audit.collect` 무료)를 대체한다. G2의 단일 full 바이너리와 G8의 나머지(로컬 감사 무료 기본값, 해시 체인)는 유효하다. 무료가 곧 기본 허용은 아니다. 신규 모듈의 `default_enabled=false`, 위험 모듈 분류, 정책·승인 규칙은 그대로 적용한다.

## 1. 배경과 문제

현재 Rete는 기능이 풍부하지만 전부 한 덩어리로 컴파일·배포된다.

- `rete-link`에 `client/console/test-hooks` feature만 있고, 데스크톱·모바일·프로토콜에는 기능별 feature가 없다.
- 프로토콜은 signaling/session 버전 exact match이고 capability가 없다. 모듈을 끈 상대와 협상할 방법이 없다.
- 런타임 토글은 산발적이다: `remote_terminal`, `host_view_only`, `privacy_mode`, `check_updates` 같은 config 키와 세션 중 스위치가 각자 다른 규칙으로 동작한다.
- 계정·조직·정책·감사가 없어 조직 단위 판정을 붙일 자리가 없다.
- 상시 PR 테스트 CI가 없어 feature 조합을 늘리면 조합 폭발을 감당할 수 없다.
- 모듈 간 결합이 공유 의존성(dock, riv, opus, virtual_display), 공유 데이터(주소록, 페어링, 레이아웃), 공유 프로토콜 variant로 얽혀 있어, 인벤토리 없이 모듈 경계를 그으면 제거 검사가 성립하지 않는다.

## 2. 목표 / 비목표

### 목표

- G1. 모든 선택 기능을 모듈로 등록하고, 5계층 판정으로 enable/disable한다. 등록 completeness는 기계 검사로 강제한다(4장).
- G2. **controller/agent 프로필**에서는 비활성 모듈의 코드·전용 의존성·문자열·권한이 산출물에서 실제로 빠진다. full 프로필은 단일 바이너리이며 산출물 제거를 약속하지 않는다. 기능 활성 여부는 런타임 토글과 정책으로 정하고, 유료 잠금은 `ui.branding`에만 건다.
- G3. 상대가 모듈을 지원하지 않거나 꺼 둔 경우에도 코어 세션(화면·입력)은 유지된다. 단, 단독 모듈 세션과 혼합 프로토콜 버전은 8장 매트릭스를 따른다.
- G4. 조직·기기 정책으로 모듈 허용·승인 필요·읽기 전용·시간 제한을 강제한다. 정책 입력은 검증 가능한 출처만 쓴다.
- G5. 정책과 상품 토큰을 단일 판정 지점에서 평가하고, 오프라인·자체 호스팅에서도 동작한다.
- G6. 모듈 활성화·정책 변경·세션 사용을 공통 감사 이벤트로 기록한다. 로컬 감사는 무료 기본값이다.

### 비목표

- N1. 코덱·전송 교체. QUIC/BBR·HW 코덱·RIV 코어는 유지한다.
- N2. 범용 플러그인 SDK와 서드파티 모듈 마켓. 1차 범위는 1st-party 모듈만이다.
- N3. 동적 코드 로딩. 모듈은 빌드 시점에 포함되거나 빠진다.
- N4. 중국어 제거 자체. 별도 트랙이며, 로케일 모듈 분리는 중국어 제거 이후로 순서를 고정한다(PRD-3 16장).
- N5. 가격·판매 단위와 결제 연동. 가격과 판매 단위(조직·기기·개인)는 비목표이며 후속 PRD에서 정한다(PRD-rest 20장).
- N6. 원격 토큰 제시 프로토콜. 상품 토큰은 로컬 앱 안에서만 검증하므로 원격 제시는 없다. 필요해지면 별도 PRD로 다룬다.
- N7. 데스크톱 세션 내 terminal 하위 세션. G7에 따라 M1 범위에서 제외하고, 도입 시 별도 보안 검토를 거친다.

### 성공 지표 (측정 방법 포함)

- controller/agent 프로필 산출물 검사에서 비활성 모듈의 전용 의존성·chunk·권한이 0건이다. 검사 대상 목록은 매니페스트가 열거하고 CI가 실행한다(M0-17·M0-19).
- capability 불일치 세션에서 코어 세션 성립이 계약 테스트로 고정된다(8장 매트릭스의 각 셀에 테스트 1개 이상).
- 정책·상품 판정 사유가 UI·로그·감사 이벤트에서 동일한 코드로 조회 가능하다(사유 코드 enum 단일 원본).
- 프로필 빌드 매트릭스가 상시 CI에서 통과한다. CI 예산은 M0-19에서 셀별 실측 기준선으로 확정한다.

## 3. 원칙

- P1. **Fail-closed for dangerous, fail-soft for session.** 위험 모듈은 판정이 불확실하면 거부한다. 모듈 거부 때문에 화면 세션 전체가 죽어서는 안 된다. 단독 모듈 세션은 예외로, 거부 사유와 함께 세션을 맺지 않는다.
- P2. **호스트 최종 권한.** 호스트 자원은 호스트의 정책·승인이 최종이다. 조직 정책이 호스트 로컬 정책을 덮는 것은 등록된 관리형 호스트에서만 허용한다(G5).
- P3. **판정은 한 곳에서.** 모듈 코드가 정책이나 상품 토큰을 직접 읽지 않는다. 레지스트리가 `Deny | Pending | Allow(constraints)`를 주입한다.
- P4. **문자열 옵션 금지.** 설정·정책·capability는 타입 있는 스키마로만 표현한다.
- P5. **릴레이는 payload를 읽지 못한다.** 단, 메타데이터 누수는 존재한다: 역할·이름·OS, 핸드셰이크 패턴과 길이, 레인 종류·수, file 스트림 바이트, 데이터그램 kind로 모듈 사용이 상당 부분 추론된다. 모듈 사용 자체를 숨기는 padding/cover traffic은 별도 결정으로 분리한다(18장).
- P6. **보안은 무료다.** E2EE·승인·세션 표시·긴급 중지·로컬 감사는 상품 여부와 무관하게 항상 동작한다.
- P7. **Confirm 전 부수효과 화이트리스트.** Confirm 이전에 허용되는 것은 핸드셰이크 암호 연산, coarse verdict 생성, 연결 자원 할당(상한 있음)뿐이다. 캡처·인코더 시작, privacy 커튼 적용, intro의 settings/audio 적용, files 태스크·direct 연결·카메라 수신·mic 싱크 개시, 모듈 판정, 감사 기록(미확인 핸드셰이크 집계 제외), 승인 요청은 Confirm 이후로 미룬다. 페어링 저장은 8장 거부 종류별 표의 예외를 따른다. 현 코드가 Confirm 전에 시작하는 플랫폼 세션 부수효과는 M0/M1에서 이 화이트리스트에 맞게 이동한다. 단, pre-warm은 Confirm 전에 허용하되 순수 계산만 허용한다: 코덱 협상 준비, 판정 입력 조립. 인코더 컨텍스트 생성 같은 장치 점유·메모리 할당은 Confirm 뒤다. 캡처 장치 열기(카메라 표시등·배타 점유)와 privacy 커튼 적용·해제는 전부 Confirm 뒤다. Confirm 전 커튼 적용은 캡처한 IK 재생만으로 호스트 화면을 가리는 DoS가 되므로 금지한다. 재연결 간격의 화면 노출은 privacy 커튼을 세션 종료 후에도 유지하는 것으로 해결한다. 세션 재개 토큰 같은 새 인증 메커니즘은 도입하지 않는다. 세션 시작 지연 예산은 기준선 대비 +1 RTT 이내로 측정한다. 미확인 핸드셰이크 자원 상한은 호스트 전체 동시 8개다. rate limit은 두 층이다. 릴레이 경유 접속의 출발지 제한은 릴레이가 자기 측에서 수행한다(키: IPv4 주소 또는 IPv6 /64 + 제어 코드, 분당 6회(현행 유지), (출발지, 코드)별 동시 4개(신규)). 직접연결은 릴레이 세션 안의 경로 승격이므로 별도 계수 지점이 없다. DirectHub QUIC 수락 경로는 출발 IP(IPv6는 /64) 단위 동시 128개와 슬라이딩 60초 분당 20회를 QUIC 수락 시점에 적용하며, 전역 미전달 상한 8개가 우선한다. 거부된 시도도 계수한다. 페어링 슬롯 선점은 현 코드의 핸드셰이크 시작 선점을 유지하는 것으로 선언을 정정한다. resume 접속과 호스트 등록 연결은 출발지 연결 상한 128개에 계수한다. 호스트 측 페어링 키는 상대 공개키 해시이며 윈도는 슬라이딩 60초다. 키 제한 소진은 전역 페어링 잠금과 별개이며 면제 경계는 아래 계수표 문장을 따른다. offering 세션이 없을 때의 DirectHub 시도도 계수하고 전역 상한 거부도 분당 계수에 포함한다. 계수는 시도 시점에 하며 계수표가 원본이다: 신규 세션·resume 세션은 출발지 연결 상한 128개와 호스트 전체 세션 상한 4개 양쪽에 계수하고, 호스트 등록 연결은 출발지 연결 상한에만 계수한다. resume 세션은 세션 상한을 넘을 수 없으며 상한 도달 시 신규·resume 모두 같은 순서로 거부한다. 페어링 키 제한 면제는 없다. 판정 시점에 정상 상대와 IK 재생을 구분할 수 없으므로 해시 기준 면제를 두지 않으며, 제한은 모든 시도에 적용한다. 전역 잠금 유발 경로는 잔존 위험으로 인정한다. IK 재생으로 정상 상대의 페어링 키를 분당 10회 소진시키면 그 상대가 5분씩 거부되는데, 완화 방안은 다음과 같이 확정한다(동결): 5분 거부는 해당 상대 공개키 해시의 신규·재페어링 시도에만 적용하고 이미 확립된 페어링 세션·resume·모듈 세션은 유지한다. 거부 중 반복 시도는 5분 거부를 연장하지 않으며 거부 기간이 끝나면 정상 상대가 다시 시도할 수 있다. IK 재생 시도는 릴레이 경유 접속의 (출발지, 코드) 분당 6회·동시 4개와 DirectHub 출발 IP 동시 128개·분당 20회, 미확인 핸드셰이크 호스트 전체 동시 8개 상한을 먼저 소모하므로 공격자는 분당 10회 소진을 유지하기 위해 더 많은 출발지·연결 자원을 써야 한다. 거부된 시도도 계수하고 정상 상대·IK 재생 구분 면제는 두지 않으며, 남은 위험(정상 상대의 신규 페어링 5분 지연)은 잔존 위험으로 수용한다. 틀린 코드 시도는 릴레이 실패 제한(10분 20회)을 따르고, 페어링 실패는 전역 5회 소진 시 영속 잠금이다. 윈도는 슬라이딩 60초다. (출발지, 코드)당 동시 세션 4개는 호스트 전체 상한 4개와 같아 단독으로는 방어가 되지 않으므로 신규 구현 항목으로 두고, 호스트 전체 세션 상한 4개는 유지한다. 출발지 전체 연결 상한 128개도 유지한다. resume 접속도 계수한다. 릴레이 분당 상한은 현행 기본값 6회를 유지한다. 근거는 server/src/broker/mod.rs의 DEFAULT_CONNECTS_PER_MINUTE 주석이다: 발급 후 스트림을 열지 않는 세션이 20여 초 슬롯을 점유하므로, 분당 6회면 한 출발지가 평균 2개만 점유하고 분당 20회면 호스트 슬롯 4개를 전부 채울 수 있다. 운영자가 설정으로 바꿀 수 있으며, 값을 올리려면 슬롯 선점 방지가 먼저다. 동결 대상은 키 정의와 제한 존재 자체다. 호스트는 릴레이가 전달하는 출발지 식별자를 신뢰하지 않으며, 페어링 키 제한은 신원 확인 전 단계에 적용하고, 그 외 호스트 측 제한은 신원 확인 후 단계에만 적용한다: 페어링 키 기준 분당 10회, 초과 시 5분 거부. 미확인 핸드셰이크는 전체 동시 상한 8개로만 제한하고, 페어링 슬롯은 핸드셰이크 시작 시 선점한다. 출발지 IP를 호스트에 전달하지 않는다. 전체 상한 8개 잠금 DoS는 릴레이·직접연결 출발지 제한으로 완화하며 잔존 위험으로 수용한다. IK 재생으로 캡처 시작을 반복 유발할 수 없어야 하며, 미확인 핸드셰이크는 rate limit과 집계 감사로만 남긴다.
- P8. **브랜딩은 표시만 바꾼다.** `ui.branding`과 화이트라벨 빌드(부록 F)는 로고·제품 표시 이름·색상·테마 묶음만 바꾼다. 상대 신원, 승인 화면, 세션 표시, 긴급 중지, 경고 문구를 가리거나 바꿀 수 없다. 제작사 표시, MIT 저작권·허가 고지, 실제 앱 식별 정보는 앱 정보 화면에 항상 남긴다. 외부 이미지 로드와 임의 CSS·스크립트는 금지한다.

rate limit 계수표 (동결, P7 원본). 본문 산문과 다르면 이 표가 우선한다. 계수 잔여 행을 포함해 전 행 동결한다.

| 경로 | 키 | 윈도 | 상한 | 현행 | 계수 시점 | 초과 처리 |
|---|---|---|---|---|---|---|
| 릴레이 경유 접속 | 출발지(IPv4 또는 IPv6 /64)+제어 코드 | 슬라이딩 60초 | 분당 6회(현행 유지), (출발지, 코드)별 동시 4개(신규, M1 릴레이 몫. 호스트 전체 상한과 같은 값이라 한 출발지의 슬롯 독점을 막지 못한다) | 분당 6회(IP·코드), 호스트 전체 세션 4, (출발지, 코드)별 동시 상한 없음 | 릴레이 수락 시도 | 거부, 거부 시도도 계수 |
| 릴레이 틀린 코드 | 출발지+제어 코드 | 10분 | 20회 | 현행 동일(FAIL_LIMIT 20, FAIL_WINDOW 10분, server/src/broker/limits.rs) | 코드 검증 실패 | 제한 |
| 직접연결 경로 승격 | none | none | 계수하지 않음(릴레이 세션 안 경로 승격) | 현행 동일 | 해당 없음 | 해당 없음 |
| DirectHub QUIC 수락 | 출발 IP(IPv6 /64) | 슬라이딩 60초 | 분당 20회, 동시 128개, 전역 미전달 8개 우선 | 도착 대기 8개(MAX_ARRIVING)만 있음, 출발지 제한 없음. 분당 20회·동시 128개는 신규 | QUIC 수락 | 거부, 거부 시도도 계수 |
| DirectHub offering 없음 시도 | 출발 IP(IPv6 /64) | 슬라이딩 60초 | DirectHub QUIC 수락 행과 합산해 분당 20회, 동시 128개, 전역 미전달 8개 우선 | 없음(신규) | DirectHub 시도 | 거부, 거부 시도도 계수 |
| DirectHub 전역 상한 거부 | 호스트 전역 | 슬라이딩 60초 | 별도 상한 없음(거부 시도는 DirectHub QUIC 수락 행의 출발 IP 분당 20회에 합산) | 없음(신규) | 전역 미전달 8개 초과 거부 시 | 거부, 거부 시도도 계수 |
| 출발지 연결 | 출발지 | 동시 | 128개 (신규·resume·호스트 등록 포함) | 128개(DEFAULT_MAX_CONNS_PER_IP). resume·호스트 등록 포함은 신규 구현 범위 | 연결 수락 | 거부 |
| 호스트 등록 연결 | 출발지 | 동시 | 128개(출발지 연결 상한에만 계수, 호스트 전체 세션 상한에는 계수하지 않음) | 128개(DEFAULT_MAX_CONNS_PER_IP) | 연결 수락 | 거부 |
| 호스트 전체 세션 | 호스트 | 동시 | 4개 (신규·resume 모두 계수, resume도 초과 불가) | 4개 | 세션 성립 시도 | 신규·resume 같은 순서로 거부 |
| 페어링 키 | 상대 공개키 해시 (면제 없음, 정상 상대·IK 재생 구분 없이 모든 시도 적용) | 슬라이딩 60초 | 분당 10회 | 없음(신규) | 신원 확인 전 시도 | 초과 시 5분 거부 |
| 페어링 실패 | 전역 | 누적 | 5회 | 5회(MAX_FAILURES, 진행 중 시도 합산) | 페어링 실패 | 영속 잠금 |
| 미확인 핸드셰이크 | 호스트 전체 | 동시 | 8개, 페어링 슬롯은 핸드셰이크 시작 선점 | 없음(신규) | 핸드셰이크 시작 | 거부 |

## 4. 모듈 인벤토리 (전수 대조 기준선)

인벤토리 원본은 `INVENTORY.md`다. 모듈은 분해 전 45종, 경계 분해(winsvc 1→4종) 후 인벤토리 기준 48종(Core 8, Shared 7, Optional 20, Platform 9, Server 4)이다. 전수 대조 범위는 INVENTORY 1절의 분모(세션 variant, FileMsg, 데이터그램, SessionMode, Tauri 커맨드, config 키·섹션, Action, Notice, 주소록 필드)이며 미매핑은 0건이다. 검사 스크립트는 세 원본에서 식별자를 긁어 매니페스트의 `protocol_variants`, `commands`, `config_keys` 선언과 양방향 차집합 0건 + 중복 선언 차단을 검사한다.

한계와 경계 사례를 명시한다. Android/iOS 네이티브 표면과 웹 라우트 추출기가 붙기 전까지 completeness 주장은 "데스크톱+프로토콜 범위"까지만 유효하다. 경계 애매 4건의 최종 소유권 확정은 해당 모듈 작업 게이트 조건이지만, 선언 자체는 M0 게이트 조건이다. 검사 스크립트는 코드에서 Action variant 전수, Notice 종류 전수, 주소록 `[[device]]` 필드 전수를 추출해 매니페스트 `actions[]`, `notice_kinds[]`, `shared_fields[]` 선언 합집합과 양방향 차집합 0건 + 중복 선언 차단을 검사한다. 선언이 비거나 추출 집합과 다르면 M0 CI 실패다. 추출 원본 (동결): Action은 `client/src-tauri/src/lib.rs`의 `enum Action`, Notice는 `crates/rete-proto/src/session.rs`의 `pub enum Notice`, 주소록 필드는 `client/src-tauri/src/devices.rs`의 `pub struct Device` 필드다. `provisional_declarations[]`는 아래 표의 경계 애매 4건 각각을 표에 적힌 임시 소유 모듈이 해당 식별자를 넣어 선언하며, 다른 모듈이 중복 선언하면 CI 실패다. 최종 확정이 안 된 선언은 매니페스트 `provisional_declarations[]`에 식별자를 명시해 임시 소유권임을 표시하며, 임시 표시가 있는 선언은 M0 CI를 통과하되 해당 모듈 작업 게이트에서는 임시 표시가 남아 있으면 실패한다.

경계 애매 4건의 식별자·임시 소유 모듈 표 (provisional_declarations, 동결):

| 식별자 | 임시 소유 모듈 | 추출 원본 | 최종 확정 게이트 |
|---|---|---|---|
| `quality` | `core.controller` | `client/src-tauri/src/devices.rs` `Device` 필드 | `core.controller` 작업 게이트 |
| `mouse` | `core.controller` | `client/src-tauri/src/devices.rs` `Device` 필드 | `core.controller` 작업 게이트 |
| `swap_ctrl_command` | `core.controller` | `client/src-tauri/src/devices.rs` `Device` 필드 | `core.controller` 작업 게이트 |
| `view_style` | `core.controller` | `client/src-tauri/src/devices.rs` `Device` 필드 | `core.controller` 작업 게이트 |

표의 4건은 `devices.address-book`이 `shared_fields[]`로 선언하되 소유 모듈은 `core.controller`이며, `core.controller`가 매니페스트 `provisional_declarations[]`에 같은 식별자를 선언한다. 다른 모듈의 중복 선언과 표에 없는 식별자의 임시 선언은 CI 실패다. 최종 확정은 표에 적힌 작업 게이트가 소유하며, 확정 전까지 임시 소유권 표시를 유지한다.

1. `app_action` Action variant 21종을 소유 모듈별로 분해해 `actions[]`로 선언한다. 모듈 비활성 테스트 빌드에 그 모듈의 action 문자열이 남으면 검사 실패다.
2. `host.winsvc`를 4종으로 분해한다: `host.winsvc`(Windows 서비스만), `system.maintenance`(uninstall·ephemeral·sysinfo), `media.metal-decode`(컨트롤러 측 Metal 디코더), `platform.capture-backends`(macOS SCK·x11·wayland 캡처 백엔드). 분해 후 기존 모듈은 48종, 신규 12종과 유료 상품 모듈 1종(`ui.branding`)을 더해 레지스트리 총수는 **61종**이다(기능 60종 무료 + 유료 1종).
3. Notice 9종을 `notice_kinds[]`로 소유 모듈에 선언한다. 모듈이 꺼진 상대에게는 그 모듈의 Notice를 보내지 않는다.
4. 주소록 `[[device]]` 필드 전수(INVENTORY 1절)를 `shared_fields[]`로 필드 단위 소유권·버전·보존 규칙을 선언한다. 구버전이 레코드를 쓸 때 모르는 필드는 보존한다(unknown-field preservation).

분류는 다섯 가지다.

| 분류 | 의미 | 예 |
|---|---|---|
| Core | 끌 수 없음 | `core.proto`, `core.link`, `core.host`, `core.controller` |
| Shared | 여러 모듈이 공유하는 인프라. 단독으로 끄지 않고 의존 모듈이 전부 빠질 때만 제거 | `usb.dock`, `codec.riv`, `media.opus`, `display.topology` |
| Optional | 5계층 판정 대상 | `terminal`, `media.mic`, `input.gamepad`, `clipboard.files` 등 |
| Platform | OS·드라이버·서비스 연동 | `system.awdl`, `host.winsvc`, 가상 디스플레이 드라이버 |
| Server | 릴레이·계정·정책·감사 수집 | `server.relay`, `account.fleet`, `policy.org` |

핵심 규칙:

- 공유 모듈은 `depends_on`으로 선언한다. 예: `input.gamepad`, `media.camera`, `media.mic`은 `usb.dock`에 의존하고, 코어 USB HID 입력도 같은 dock 싱글턴을 쓰므로 gamepad를 꺼도 dock은 남는다. 제거 검사는 "모듈 전용 의존성"과 "공유 의존성"을 구분한다.
- `codec.riv`는 인코더·데스크톱 디코더·웹 WASM에 걸친 Shared 모듈로 등록한다. 코덱 선택 정책은 별도 Optional 모듈이 아니라 미디어 코어 설정으로 둔다.
- 기존 인벤토리에서 누락됐던 기능(코어 입력, device_action, host mute, 커서 미러링, 직접연결, 다중 화면 개요·팝아웃, Metal 디코더, 트레이, 주소록, 배경화면, sysinfo, login item, uninstall, ephemeral 정리)은 `INVENTORY.md`에서 모듈 또는 코어 기능으로 전부 매핑한다.
- 신규 모듈 12종: `account.fleet`, `policy.org`, `audit.collect`, `files.manager`, `automation.cli`, `automation.mcp`, `net.port-forward`, `session.recording`, `ops.wall`, `ops.power`, `relay.managed`, `agent.headless`. 로컬 감사는 모듈이 아니라 코어 기능이다(G8).
- 유료 상품 모듈 `ui.branding`(Optional, Local, 광고 제외, wire variant 없음, 기본 꺼짐, 진입 M4)은 사용자 지정 로고·제품 표시 이름·색상·테마 묶음을 바꾼다. 앱에 이미 있는 테마(라이트/다크 등)는 기존 기능이라 무료다. 4층 이용권 검사를 받는 유일한 모듈이다. 판정 규칙은 PRD-3 10장이, 보안 규칙은 3장 P8이 원본이다. 화이트라벨 빌드는 모듈이 아니라 빌드 설정이므로 모듈 수에 넣지 않으며 부록 F가 원본이다.
- 레지스트리 총수는 분해 후 기존 48종 + 신규 12종 + `ui.branding` 1종 = **61종**이다(기능 60종 무료 + 유료 1종). `auth.piv`·`deploy.legacy`는 예약 ID일 뿐 레지스트리에 넣지 않으며, 수요 확인 시 신규 모듈로 등록한다. ID 단일 원본은 이 문서와 `INVENTORY.md`이며, `audit.log`은 폐기된 이름(현행 `audit.collect`), `core.relay`는 폐기된 이름(현행 `server.relay` 등 서버 분해 모듈)이다. 폐기 ID는 재사용하지 않는다.
- extension_id 배정표는 부록 C에 동결한다. 광고 제외 모듈의 `protocol`은 None이며 tombstone extension_id는 매니페스트 `tombstone_extension_id: Option<u16>`에 실어 부록 C 배정표와 대조한다. tombstone 모듈의 `advertised_actions`는 빈 목록, `advertise_priority`는 0이다. 광고 대상은 상대 판정에 필요한 모듈뿐이다: 양쪽 역할 Optional과, 세션에서 상대 판정이 필요한 신규 모듈(`files.manager`, `net.port-forward`, `session.recording`, `ops.wall`, `ops.power`)이다. 로컬 전용 모듈(`devices.address-book`, `system.update`, `console.web`, `console.tv`)과 서버 모듈(`account.fleet`, `policy.org`, `audit.collect`, `relay.managed`, `automation.cli`, `automation.mcp`, `agent.headless`)은 광고하지 않는다. 조직 정책 존재를 상대에게 새지 않기 위해서다. `ui.branding`은 wire 노출이 없어 extension_id를 배정하지 않는다(protocol None, tombstone 아님). `peer_unsupported` 판정은 광고 대상 모듈에만 적용된다.
- winsvc 분해 4종의 분류: `host.winsvc`는 Platform, `system.maintenance`는 Platform, `media.metal-decode`는 Shared(컨트롤러 디코딩 능력은 코덱 협상 필드로 알리며 모듈 광고 대상이 아니다), `platform.capture-backends`는 Platform이다. 분해 후 분류 합계는 Core 8, Shared 7, Optional 20, Platform 9, Server 4 = 48종이다. 신규 12종과 `ui.branding`(Optional 1종)을 더하면 61종이다.

## 5. 목표 아키텍처

```mermaid
flowchart TB
  subgraph Client["클라이언트 (desktop / mobile / web)"]
    REG["Module Registry<br/>manifest + 5계층 판정"]
    UI["Registry-driven UI"]
    MODS["Modules"]
    CORE["Core<br/>proto · link · session · local audit"]
    REG --> UI
    REG --> MODS
    MODS --> CORE
  end
  subgraph ServerSide["서버 (릴레이 핫패스 밖)"]
    RELAY["Relay<br/>바이트 중계만"]
    ACCT["Account / Fleet"]
    POL["Policy 번들 서명·배포"]
    AUD["Audit 수집"]
  end
  CORE <-->|"QUIC · E2E"| RELAY
  REG -.->|"정책 번들·상품 토큰 동기화"| ACCT
  POL -.-> REG
  REG -.->|"감사 이벤트 (정책으로 켬)"| AUD
```

### 크레이트 전략

- 신규 `crates/rete-module`: 매니페스트 타입, 레지스트리, 판정 엔진, 사유 코드, 제약 타입, 감사 이벤트 타입. **순수 판정 코어**로 유지한다.
- 판정 입력 조립은 별도 어댑터 계층이 맡는다: 상품 토큰 서명 검증(암호화), 정책 번들 로딩·검증(IO), capability 광고 파싱. 어댑터가 검증된 입력을 순수 코어에 넣고, 코어는 IO·암호화를 모른다.
- 기존 크레이트는 당장 쪼개지 않는다. feature 게이트를 먼저 넣고, 무거운 의존성을 끌고 오는 모듈만 별도 크레이트로 추출한다.
- 추출 기준: ①전용 대형 의존성 ②플랫폼 드라이버·권한 ③서버/클라이언트 중 한쪽만 필요 ④독립 버전 관리가 필요한 프로토콜 확장. 넷 중 둘 이상이면 추출 후보.
- 프런트엔드는 모듈별 lazy route/chunk로 나눈다. 로케일 파일 분리는 중국어 제거 트랙 완료 후 같은 작업으로 합친다. 그 전까지 신규 문자열은 en 원본 + ko로만 추가한다.

### 레지스트리 생성과 드리프트 방지

- 각 앱은 명시적 레지스트리(컴파일 타임 목록)를 선언한다. 동적 등록·리플렉션에 의존하지 않는다.
- 매니페스트 단일 원본에서 Rust/TS/Kotlin/Swift 바인딩을 **코드 생성**한다. JSON 문자열 equality 대조만으로는 의미 일치를 보장하지 않으므로 소비 방식을 코드 생성으로 확정한다.
- 인벤토리 completeness 검사(4장)와 매니페스트 드리프트 검사를 M0 CI 게이트에 넣는다.

## 6. 5계층 판정

### 층별 정의

| 층 | 질문 | 원본 | 변경 시점 |
|---|---|---|---|
| 1. 컴파일 | 이 산출물에 모듈이 들어 있는가 | 빌드 프로필/feature | 배포 |
| 2. 런타임 | 사용자가 이 기기에서 켰는가 | 로컬 설정 | 즉시 |
| 3. 정책 | 조직·기기 정책이 허용하는가 | 서명 정책 번들(관리형) + 호스트 로컬 정책 | 정책 배포/세션 |
| 4. 상품(entitlement) | `ui.branding` 상품 토큰이 유효한가(그 밖의 모듈은 검사하지 않고 항상 통과) | 서명 상품 토큰, 오프라인 검증(원본 PRD-3 10장) | 발급·만료 |
| 5. Capability | 상대가 모듈·버전을 지원하는가 | E2E 핸드셰이크 광고 | 세션 |

플랫폼 권한(OS 권한·드라이버)은 층이 아니라 판정 입력으로 취급하고 사유 코드로만 구분한다.

### 판정 결과 타입

```text
Decision = Deny { reason: ReasonCode }
         | Pending { approval: ApprovalRequest }   // 시작 금지, 승인 대기
         | Allow { constraints: Constraints }

ApprovalRequest {
  approver: ApproverId,                // HostUser | OrgAdmin{org_id} | DeviceOwner
  module: ModuleId,
  peer: PeerKeyHash,
  params_hash: Hash,
  expires_at: Timestamp,
}

Constraints {
  read_only: bool,                     // 의미는 모듈 매니페스트가 선언 (아래)
  expires_at: Option<Timestamp>,
  subsession_limit: u8,                // 매니페스트 상한 이하로만 낮출 수 있음
}


// 판정은 주체 키와 함께 반환한다: (module, role, peer_key_hash, session_id)
```

- 정책 액션 `read_only`/`time_limited`는 제약付き 허용으로, `approval_required`는 `Pending` 제3 상태로 표현한다. `Pending`에서는 모듈을 시작할 수 없다. 모듈 코드는 정책을 다시 읽지 않고 제약만 따른다(P3).
- `read_only` 의미 대응표 (동결). 아래 표가 원본이며 매니페스트 `read_only_semantics`는 이 표와 같아야 한다. 표에 없는 모듈은 `read_only_semantics`가 없으며 `read_only` 정책 액션을 받으면 판정 입력 오류로 거부한다.

  | 모듈 | ReadOnlyKind | 의미 |
  |---|---|---|
  | `terminal` | OutputOnly | 출력만, 입력 차단 |
  | `media.mic` | InjectBlocked | 호스트 주입 차단 |
  | `clipboard.files`, `files.manager` | DownloadOnly | 다운로드만, 업로드 차단 |
  | `clipboard.text-image` | DownloadOnly | 호스트→컨트롤러 방향만 |
  | `app.remote`, `display.virtual`, `display.extension`, `media.camera` | ViewOnly | 보기만, 조작 차단 |
  | `session.view-only` | ViewOnly | 보기 전용 강등 자체 |
- 병합 대수: 층간·양쪽·의존 모듈 제약을 모두 합성한다. `read_only`는 OR, `expires_at`은 최소값, `subsession_limit`은 최소값으로 합성한다. 어느 한쪽이라도 `Deny`면 `Deny`, `Deny` 없이 `Pending`이 있으면 `Pending`이다. 의존 모듈의 `Pending`은 상위 모듈로 전파한다. Pending 승인 후 제약은 승인 시점 snapshot으로 합성한다.
- `disabled_local`이 상품 사유보다 앞에 표시되는 것은 의도다. 꺼 둔 `ui.branding`은 켠 뒤에야 상품 상태를 알린다. 설정 화면에는 꺼진 상태에서도 `ui.branding`이 유료 상품임을 표시한다.
- 상품 토큰 상태는 유효·없음·만료 3종만 판정 입력으로 넣는다(M0 입력 타입). 유효하면 `ui.branding`을 적용하고, 없음·만료이면 기본 테마로 동작한다. 세션, 연결, 다른 모듈은 상품 상태와 무관하게 동작한다. grace와 기존 세션 유지 규칙은 없다.
- 승인은 대기·승인·거부·시간초과 상태를 가진다. 승인 요청은 Confirm 이후에만 생성하고(P7), 모듈·상대 신원·파라미터 해시·만료 시각에 바인딩한다. 재요청 rate limit과 거부 후 cooldown을 둔다.

### Pending 승인 상세

#### 수명주기

- 요청마다 `request_id`를 발급해 취소·재요청·다중 Pending을 구분한다. `request_id`는 판정 쪽(승인 요청을 받는 쪽)이 생성하는 128비트 난수다. 원격 승인 등록에서는 판정 쪽인 호스트가 생성한다. 원본은 PRD-2 8장 envelope 절이다.
- 타임아웃은 60초이며 초과 시 `approval_denied`로 확정한다. 기산점은 PRD-2 8장 envelope 절이 원본이다. 단독 세션(terminal·ModuleStandalone)은 중간 상태 진입 시각부터 센다. 데스크톱 하위 세션(envelope·기존 variant)은 Pending 생성 시각부터 센다. 단독 중간 상태와 Pending은 단일 기산이므로 Pending이 늦게 생성돼도 상한은 연장되지 않는다.
- grant 만료와 60초 상한 중 먼저 오는 쪽이 우선한다. 만료 후 도착한 승인은 폐기한다.
- 호스트는 Pending 진입 1초 안에 `ApprovalNotice(state=0)`를 보낸다. notice에는 approval_generation을 실어 stale notice를 폐기한다.
- 확정 신호는 `ApprovalNotice` 하나다. 거부 시 병행 채널은 모듈 종류를 따른다: envelope 모듈은 envelope `Refuse`, 기존 variant·단독 세션 모듈은 `ModuleRefusal`이다. notice와 병행 거부 중 먼저 도착한 쪽이 확정이며 늦은 쪽은 폐기한다.
- 승인 확정(notice state=1) 뒤 시한은 1초다. envelope 모듈은 Accept를 보내고, 기존 variant·단독 세션 모듈은 모듈 시작(셸 시작·토글 적용)으로 확정한다. 시한을 넘기면 승인은 소멸하고 새 승인이 필요하다. 대칭 variant 송신 시한도 1초다.
- 승인자가 없는 환경(agent/headless, SYSTEM 서비스, 무인 호스트)에서는 `approval_required` 정책을 사전 등록된 승인자(조직 관리자 원격 승인)가 있을 때만 허용한다. 없으면 정책 배포 시점에 검증 오류로 거부한다.
- 승인 요청과 응답은 control 레인의 전용 variant로 오간다.

#### 원격 승인 (호스트 등록·폴링·서명)

- 채널: 호스트가 조직 서버에 승인 요청을 등록하고(기기 등록 키 서명), 관리자는 관리자 앱에서 조직 계정 인증(2FA 포함) 후 승인/거부한다. 호스트는 서버를 2초 간격으로 폴링하며, 60초 안에 응답이 없으면 `approval_denied`로 확정한다. 서버는 요청 내용을 볼 수 있으나 승인 위조는 관리자 서명으로 막는다. 호스트의 등록·폴링은 기기 등록 키 서명으로 인증한다.
- 서명 대상: 결정값(승인/거부), 승인자 키 ID, 조직 ID, `request_id`, 호스트 기기 등록 키 해시, 세션 ID(호스트 생성 128비트 nonce), 모듈 extension_id, `params_hash`, 만료 시각 전수다. 서명 대상 배열 순서는 나열 순서를 따른다. 호스트는 결정 서명을 검증할 때 이 필드 전수를 자기가 보낸 요청의 값과 대조하고, 하나라도 다르면 승인을 거부한다.
- 서명 방식: 서명은 Ed25519다. 서명 바이트는 전 서명(승인·인증서·폐기·등록·폴링) 공통으로 도메인 문자열 + 0x00 + CBOR 배열 바이트 길이 접두사(u32 BE) + 서명 원소를 제외하고 배열 헤더를 원소 수에 맞게 다시 쓴 CBOR 배열 바이트다. 검증도 같은 방식으로 수행하며 비정규 인코딩은 거부한다.
- 서명 위치: 서명은 등록 payload 마지막 원소와 폴링 요청 본문 마지막 원소에 싣는다. 서명 대상 배열은 각 payload에서 서명 원소를 제외한 모든 앞 원소다(2026-12-26 erratum, `M2-decision-record.md` D35). 즉 9원소 등록 payload는 앞 8원소 전부, 4원소 폴링 인증 payload는 앞 3원소를 서명한다. 결정 서명은 `[결정값, 승인자 키 ID, 서명 bstr 64]` 구조이며 인증서 공개키로 검증한다. 폴링 인증 payload는 `[request_id, 폴링 nonce bstr 16, 시각 u64(Unix 초), 서명 bstr 64]`이며 기기 등록 키로 서명한다.
- 서명 도메인: 승인은 `rete-approval-v1`, 폴링은 `rete-approval-poll-v1`, 등록은 `rete-approval-register-v1`, 인증서는 `rete-admin-cert-v1`, 폐기 목록은 `rete-revocation-v1`이다. 도메인 문자열은 `PRD-rest-categories.md` 부록 E의 서명·파생 도메인 문자열 행에 따라 2026-12-27 Rete 이름으로 전면 치환됐으며 legacy 도메인 이중 수용은 없다.
- 필드 타입: 결정값 u8(1=승인, 2=거부), 승인자 키 ID bstr 16, 조직 ID bstr 16, `request_id` bstr 16, 호스트 키 해시 bstr 32(SHA-256), 세션 nonce bstr 16, extension_id u16, `params_hash` bstr 32(SHA-256), 만료 시각 u64(Unix 초)다.
- 등록 payload: `[request_id, 조직 ID, 호스트 키 해시, 세션 nonce, extension_id, 파라미터 원본 CBOR 맵 바이트, params_hash, 만료, 서명]`이다. 필드 타입은 request_id bstr 16, 조직 ID bstr 16, 호스트 키 해시 bstr 32, 세션 nonce bstr 16, extension_id u16, 파라미터 원본 bstr, params_hash bstr 32, 만료 u64, 서명 bstr 64다. 서버 등록 payload는 서명 조립에 필요한 전 필드를 포함한다.
- 폴링 응답: `[결정 서명 또는 null, 인증서, 폐기 목록]`이다. 인증서와 폐기 목록은 결정 전에도 항상 싣고, 미등록 request_id는 null 결정으로 응답한다.
- 관리자 인증서: 조직 키가 서명한 5원소 CBOR 배열 `[조직 ID, 승인자 키 ID, 관리자 공개키, 만료, 서명]`이며, 타입은 `[조직 ID, 승인자 키 ID, 관리자 공개키 bstr 32바이트, 만료 u64, 서명 bstr 64]`이다. 승인자 키 ID는 관리자 공개키 SHA-256 앞 16바이트이며, 인증서 scope는 조직 전체다. 인증서 검증은 서명 원소를 제외하고 헤더를 다시 쓴 배열 바이트로 수행한다.
- 폐기 목록: `[발급 시각 u64, 단조 버전 u64, [승인자 키 ID], 조직 키 서명 bstr 64바이트]`로 폴링 응답에 실린다. 키 ID는 바이트 사전순 정렬과 중복 제거가 canonical이다. 단조 버전이 우선하고 미래 발급 시각은 거부한다. 발급 시각 기준 stale 72시간을 넘으면 원격 승인을 거부한다. 폐기 판정은 9장 폐기 목록과 stale 72시간 규칙을 따른다.
- 서버 거부와 노출: `request_id` 재사용과 만료 등록 재제출은 서버가 거부한다. 파라미터 원본이 서버에 노출되는 것은 수용한다.
- 폴링 nonce: 서버는 폴링 nonce를 60초 저장하고 시각 허용 오차는 30초다. nonce 저장 키는 (조직 ID, `request_id`, 호스트 키 해시) 튜플이다. 같은 키의 nonce 재사용은 60초 안에 거부하며, 키가 다르면 서로 독립이다. 폴링 nonce 재생 윈도는 60초다.
- 승인 화면 표시: 서버는 승인 화면 표시용 파라미터 원본을 관리자 앱에 전달한다. 앱은 해시를 재계산해 대조한 뒤에만 서명한다.

#### 파라미터와 params_hash

- 파라미터 원본은 문자열 키 CBOR 맵 바이트이며 `params_hash`와 같은 CBOR 맵 바이트로 전달된다. canonical은 PRD-2 부록 G의 canonical CBOR 맵 규칙(키 인코딩 바이트 길이순, 동률이면 바이트 사전순)이며 중복 키는 거부한다. 중첩 맵도 같은 규칙을 재귀 적용한다. 값은 정수·문자열·bool·null·배열·맵만 허용하고, 정수는 최단형, 부동소수점은 금지한다.
- `params_hash`는 모듈별 canonical 인코딩 바이트의 SHA-256이다.
- params 상한은 중첩 깊이 4, 총 크기 16KiB다. 초과는 `temporarily_unavailable`로 거부한다.
- 승인 grant는 해당 세션·모듈·파라미터 해시에만 유효하며, 파라미터가 바뀌면 무효다.
- terminal 파라미터 원본은 문자열 키 CBOR 맵 `{"terminal_id": u32, "cols": u16, "rows": u16}`이며 resume 토큰은 제외한다. 값 범위는 `terminal_id` 1 이상, `cols` 1..=1000, `rows` 1..=500이며 코드 clamp 범위와 같다. 범위 밖·키 누락·추가 키는 `temporarily_unavailable`로 거부한다. terminal id 0인 Open도 같은 사유로 거부한다.

#### grant와 채널

- grant 소비 기록은 로컬 감사 저장소에 남겨 재시작 뒤에도 일회성을 보장한다. grant는 1회 소비이며 같은 파라미터 재요청에도 새 승인이 필요하다. 취소 통지가 grant 소비보다 먼저 도착하면 취소가 이긴다.
- 컨트롤러 측 Pending은 ControllerMsg `ApprovalNotice`(같은 payload)로 통지한다. 취소는 HostMsg `ApprovalCancel`로 보낸다. 대칭 variant의 승인 주체는 컨트롤러 사용자이며, 취소 payload는 `[request_id bstr 16, extension_id u16]`다.
- `ApprovalNotice` payload는 `[request_id, extension_id: u16, subsession_id: u32, approval_generation: u16, terminal_id: u32, state: u8(0=대기,1=승인,2=거부,3=만료)]`이다. `ApprovalCancel` payload는 `[request_id bstr 16, extension_id u16]`이다.
- `ModuleRefusal`은 양방향이다. HostMsg `ModuleRefusal`은 호스트 거부, ControllerMsg `ModuleRefusal`은 컨트롤러 거부다(원본 PRD-2 부록 D).
- approval_generation: mic·terminal 등 기존 variant·단독 세션 모듈의 approval_generation은 초기값 1, 상태 변경마다 +1, 0은 무효다(원본 PRD-2 8장 envelope 절).
- terminal: Pending의 subsession_id는 0이며 Open 특정은 notice의 terminal_id로 한다. 비-terminal notice의 terminal_id는 0이며 terminal id 0은 할당하지 않는다. terminal 승인은 Open 단위이고, mic 토글 해제는 취소다.
- mic: Pending의 subsession_id는 0이다. 재요청은 새 request_id를 발급하고 이전 Pending은 취소한다. 토글 해제는 extension_id 기준으로 취소에 대응시킨다. notice(state=0) 수신 전 토글 해제도 extension_id 기준 취소로 처리하며, 호스트는 해당 모듈의 대기 중 Pending을 취소하고 취소 뒤 도착한 notice를 폐기한다. mic 승인 전 오디오 데이터그램은 폐기한다.
- 권한 판정(매니페스트 `permissions[]`): Permission 판정은 (permission, platform, role) 셀로 하며, 호스트 전용 권한을 컨트롤러 역할이 선언하면 거부한다.

#### 상한

| 항목 | 값 | 비고 |
|---|---|---|
| 동일 상대의 동시 Pending | 2개 | |
| 상대별 누적 승인 요청 | 시간당 10회 | 모듈을 바꿔가며 반복하는 승인 피로 방지 |
| 거부 후 cooldown | 5분 | |
| 승인 타임아웃 | 60초 | 기산점은 PRD-2 8장 envelope 절 |
| 호스트 폴링 간격 | 2초 | 원격 승인 서버 |
| Pending 진입 notice 송신 | 1초 이내 | 호스트 |
| 대칭 variant 송신 시한 | 1초 | |
| 승인 확정 뒤 Accept 또는 모듈 시작 시한 | 1초 | 초과 시 승인 소멸 |
| 서버 폴링 nonce 저장·재생 윈도 | 60초 | nonce 재사용 거부 |
| 시각 허용 오차 | 30초 | 폴링 인증 |
| params 중첩 깊이 / 총 크기 | 4 / 16KiB | 초과는 `temporarily_unavailable` |
| 폐기 목록 stale 상한 | 72시간 | 초과 시 원격 승인 거부 |

### 사유 코드 (닫힌 집합)

| 사유 | 의미 | UI |
|---|---|---|
| `not_included` | 컴파일 제거됨 | 표시하지 않음 |
| `disabled_local` | 런타임 꺼짐 | 설정에서 켜기 안내 |
| `dependency_unavailable` | 의존 모듈이 꺼짐/없음 | 의존 모듈 안내 |
| `policy_denied` | 정책 금지 | 관리자 정책 안내 |
| `approval_denied` | 호스트 승인 거부·시간초과 | 사유 표시, cooldown 안내 |
| `entitlement_required` | `ui.branding` 상품 토큰 없음 또는 대상·서명 불일치(상품 전용, 기본 테마로 동작) | 기본 테마 사용 안내 |
| `entitlement_expired` | `ui.branding` 상품 토큰 만료(상품 전용, 기본 테마로 동작) | 갱신 안내 |
| `peer_unsupported` | 상대 미지원/버전 교집합 없음/보안 최소 버전 미만 | 상대 업데이트 안내 |
| `platform_unavailable` | OS·드라이버·권한 없음 | 권한/드라이버 안내 |
| `module_busy` | 점유 충돌 (mic 등 Exclusive 모듈) | 사용 중 표시, 대기/재시도 안내 |
| `session_mode_forbidden` | 현재 SessionMode에서 금지 | 모드 안내 |
| `quota_exceeded` | 예약. 생산자가 없어 발생하지 않는다. 번호 재사용 금지 | — |
| `audit_unavailable` | 감사 기록 불가로 fail-closed | 저장 공간·권한 복구 안내 |
| `temporarily_unavailable` | 일시 오류 | 재시도 안내 |

### 표시 우선순위와 병합 규칙

- 표시 우선순위는 **사용자 조치 가능성** 기준이다: `disabled_local` > `session_mode_forbidden` > `peer_unsupported` > `platform_unavailable` > `dependency_unavailable` > `module_busy` > `temporarily_unavailable` > `audit_unavailable` > `approval_denied` > `entitlement_*`(`ui.branding` 전용) > `policy_denied` > `not_included`(비표시). 사용자가 고칠 수 있는 사유가 다른 안내 뒤에 가려지지 않는다.
- 감사 기록 우선순위는 표시와 분리한다. 감사에는 모든 층의 판정 결과를 기록하고, 대표 사유는 정책 > 상품(entitlement) > 나머지 순으로 남긴다.
- 양쪽 판정 병합: 호스트 자원 모듈은 호스트 `Deny`가 최종이며, 컨트롤러 UI에는 호스트 사유를 표시하되 정보량 제한(8장)을 따른다. 컨트롤러 로컬 모듈은 컨트롤러 판정이 최종이다.
- 역할별 포함 여부: 로컬에 호스트 역할 모듈이 없으면 호스팅 요청은 `not_included`, 상대에게 요청하는 것은 상대 판정을 따른다. 상대가 모듈을 광고하지 않으면 `peer_unsupported`다.

### snapshot과 즉시 적용

- 판정은 세션 시작 시점에 고정한다. 예외는 호스트 긴급 중지와 정책 즉시 deny이며, 이때 모듈 하위 세션을 종료하고 persistent 상태 처리 규칙(15장)을 따른다.
- snapshot 예외는 다음 전부다. 각 경우 하위 세션을 종료하고 감사에 남긴다: 정책 즉시 deny, `time_limited` 만료, 승인 만료, 로컬 런타임 비활성화(사용자가 끄면 즉시 종료), 정책 번들 TTL 만료로 인한 위험 모듈 거부 전환. 상품 토큰 만료는 세션을 바꾸지 않고 기본 테마로 돌아갈 뿐이다.

## 7. 모듈 매니페스트 스키마

```text
type ModuleId = String        // 점 표기 소문자, 예: media.mic. 불변
// 이름 규약과 Permission 매핑은 스키마 아래 표가 원본이다.
type GrantId = String         // 상품 grant 이름. 값은 `ui.branding` 하나이며 상품 토큰의 grant 필드와 같아야 한다.
type SharedDataId = String    // 공유 데이터 식별자, 예: address-book, pairing, layout
type MigrationRef = { from: u32, to: u32, path: String }
type SettingKind = Bool | Int { min: i64, max: i64 } | String { max_bytes: u32 } | Enum([String])
type SettingsSchema = { keys: [{ key: String, kind: SettingKind }] }  // 설정 스키마 필드 형식 (동결, E-03)
type AssetRef = { name: String, kind: Driver | Helper | Installer, platforms: [Platform] }
type ServiceRef = { name: String, kind: Accessibility | Foreground | Broadcast | SystemService, platforms: [Platform] }
type RuntimePath = UsbDevicePath | DirectPath | RelayPath | LocalNetwork
type Platform = Windows | Macos | Linux | Android | Ios | Web | Server
type Role = Host | Controller | Relay | Agent | Local | Server
type Permission = Microphone | Camera | Accessibility | ScreenCapture | InputInjection | DriverInstall | Autostart | FileAccess | NetworkListen
type AuditEventKind = session | module | policy | approval
type SemVer = String          // "MAJOR.MINOR.PATCH"
type SessionMode = Desktop | Terminal | Application | ViewOnly | Extension | DeviceAction | ModuleStandalone  // 나열 순서는 현 코드 순서이며 wire 값이 아니다. wire 값 원본은 PRD-2 8장 단독 모듈 세션 협상 절
type ReadOnlyKind = OutputOnly | DownloadOnly | InjectBlocked | ViewOnly

ModuleManifest {
  schema_version: u32,                // 매니페스트 스키마 자체의 버전
  id: ModuleId,                       // 점 표기, 불변
  version: SemVer,                    // 모듈 API 버전. wire 버전과 분리
  kind: Core | Shared | Optional | Platform | Server,
  depends_on: [{ module: ModuleId, for_role: Role, target_role: Role,
                 build_when: { platforms: [Platform], roles: [Role], for_role: Role }, // for_role이 조건 적용 역할
                 runtime_when: Option<RuntimePath> }],
                                      // build_when이 비면 무조건. runtime_when은 enum
                                      // (UsbDevicePath 등)이며 빌드 폐쇄에 쓰지 않음
  conflicts_with: [ModuleId],
  platforms: { host: [Platform], controller: [Platform], relay: [Platform], agent: [Platform], local: [Platform], server: [Platform] }, // 역할별 platforms. 61종 표가 원본, 미선언 역할은 빈 목록
  roles: [Host | Controller | Relay | Agent | Local | Server],
  entitlement: Option<GrantId>,       // 상품 grant. ui.branding만 값이 있고 나머지 모듈은 None(4층 항상 통과, 원본은 잔여 필드 표)
  sharing: Exclusive | Shared | PerController,               // 다중 컨트롤러 충돌 규칙
  permissions: [{ permission: Permission, platforms: [Platform], roles: [Role] }],
  protocol: Option<{
    extension_id: u16,
    wire_min: u16, wire_max: u16, wire_security_floor: u16,  // 보안 최소 버전
    lanes: [Control | Bulk],          // file 레인 선언 금지 (G6)
    max_frame_bytes: u32,
    queue_bytes: u32,                 // 모듈별 큐 점유 상한
    drop_policy: Never | CoalesceLatest | DropOldest,
    max_subsessions: u8,
  }>,
  tombstone_extension_id: Option<u16>,
  protocol_variants: [String],        // 인벤토리 대조용: 기존 variant 이름
  commands: [String],                 // 인벤토리 대조용: Tauri 커맨드
  config_keys: [String],              // 인벤토리 대조용: 설정 키
  actions: [String],                  // 하위 식별자: app_action variant 소유권 (B4)
  advertised_actions: { host: [String], controller: [String] }, // 부록 I 영문 이름. 비트 위치는 부록 I 표의 전역 위치이며 역할별 목록은 빈 자리를 건너뛰지 않는다
  notice_kinds: [String],             // 하위 식별자: Notice 종류 소유권 (B4)
  shared_fields: [{ record: String, field: String, version: u32 }],  // 공유 레코드 필드 소유권 (B4)
  provisional_declarations: [String], // 경계 애매 4건의 임시 소유권 표시(4장 표). 모듈 작업 게이트에서 잔존 시 실패
  read_only_semantics: Option<ReadOnlyKind>,  // enum: OutputOnly | DownloadOnly | InjectBlocked | ViewOnly. 없으면 액션 수신 불가
  advertise_priority: u8,             // 광고 예산 초과 시 생략 순서 (낮을수록 먼저 생략)
  session_modes: [SessionMode],       // 허용 세션 모드. 비면 Desktop만. ModuleStandalone은 신규 단독 모드 (잔여 필드 표)
  coalesce_key: Option<String>,       // CoalesceLatest 합침 키 선언
  role_code_paths: { host: [String], controller: [String], relay: [String], agent: [String], local: [String], server: [String] },
  policy_tags: [String],              // 정책 그룹 템플릿용 (예: shell, file-transfer)
  default_enabled: bool,
  settings_schema: Option<SettingsSchema>,  // 신설(E-03). None=설정 없음, Some=설정 키 스키마
  settings_version: u32,
  data_version: u32,
  migration: Option<MigrationRef>,    // 설정/데이터 마이그레이션 경로
  data_retention: KeepOnDisable | DeleteOnDisable | KeepDays(u32),  // 다운그레이드 처리는 migration에 선언
  shared_data: [SharedDataId],        // 주소록·페어링·레이아웃 등 공유 데이터 선언
  assets: [AssetRef],                 // 드라이버, helper 바이너리, 설치 프로그램
  services: [ServiceRef],             // 접근성 서비스, FGS, Broadcast extension 등
  ui_surfaces: [Menu | Toolbar | Settings | SessionTab],
  audit_events: [AuditEventKind],
  lifecycle_hooks: [OnEnable | OnDisable | OnPolicyDeny | OnEntitlementExpire],
  max_datagram_rate_per_sec: Option<u32>,  // 데이터그램 rate 상한(데이터그램/초). None=미선언, 0 금지 (M1 errata, PRD-3 15.2)
}
```

이름 규약 (동결):

| 대상 | 규약 | 검증 |
|---|---|---|
| `MigrationRef.path` | 저장소 루트 상대 경로, `/` 구분 | 절대 경로·`..` 구간 금지 |
| `AssetRef.name` | 소문자 하이픈 | `^[a-z0-9][a-z0-9-]*$` |
| `ServiceRef.name` | OS 서비스 이름 그대로 | 플랫폼별 서비스 이름과 대조 |

Permission 매핑 (동결): 9종 전수 × 플랫폼 축 표가 원본이며, 선언 가능 역할 열이 역할 축이다. 셀 표기: 권한 이름 = 그 플랫폼에서 요구되는 OS 권한·능력, `없음` = 역할·플랫폼은 성립하나 OS 권한 요구가 없음, `—` = 그 플랫폼에서 해당 권한 선언 자체가 성립하지 않음. 매니페스트 `permissions[]`의 (permission, platforms, roles)는 역할이 선언 가능 역할 열에 있고 셀이 `—`가 아닌 조합만 선언할 수 있으며, 위반은 매니페스트 검증 실패다. 호스트 전용 권한(ScreenCapture·InputInjection·DriverInstall의 Host 선언)을 컨트롤러 역할이 선언하면 거부한다.

| Permission | 선언 가능 역할 | Windows | Macos | Linux | Android | Ios | Web | Server |
|---|---|---|---|---|---|---|---|---|
| Microphone | Host, Controller, Agent | 마이크 접근 | 마이크 | 마이크 (포털) | RECORD_AUDIO | 마이크 | — | — |
| Camera | Host, Controller | 카메라 접근 | 카메라 | 카메라 (포털) | — | — | — | — |
| Accessibility | Host | 없음 | 손쉬운 사용 | 없음 | 접근성 서비스 | — | — | — |
| ScreenCapture | Host | 없음 | 화면 기록 | 화면 공유 포털 | MediaProjection | Broadcast 확장 | — | — |
| InputInjection | Host | 없음 | 손쉬운 사용 | 입력 포털/uinput | 접근성 서비스 | — | — | — |
| DriverInstall | Host, Local | 드라이버 설치 (관리자) | 시스템 확장 | 커널 모듈 (관리자) | — | — | — | — |
| Autostart | Local | 로그인 항목/서비스 | 로그인 항목 | — | — | — | — | — |
| FileAccess | Host, Controller, Local, Agent | 파일 접근 | 파일·폴더 접근 | 파일 접근 | — | 파일 접근 | 파일 선택 | — |
| NetworkListen | Host, Relay, Server, Agent | 방화벽 수신 허용 | 로컬 네트워크 | 수신 소켓 | — | 로컬 네트워크 | — | 수신 소켓 |

스키마 검증 (동결):

| 검증 | 규칙 | 위반 시 |
|---|---|---|
| `advertised_actions` 길이 (광고 모듈) | `protocol`이 있고 tombstone이 아닌 광고 모듈은 `advertised_actions.host`와 `advertised_actions.controller`의 길이가 각각 부록 I 해당 모듈 행의 전역 위치 수(최고 비트+1)와 같아야 한다. 수용 역할이 아닌 위치는 빈 문자열 `""`, 수용 위치는 부록 I 영문 이름과 같아야 하며 중복 이름은 금지한다 | 매니페스트 검증 실패 |
| `advertised_actions` 예외 (tombstone·비광고) | tombstone 모듈과 광고 제외 모듈(`protocol`이 None)은 부록 I 행이 없으며 `advertised_actions.host`와 `advertised_actions.controller`가 모두 빈 목록이고 `advertise_priority`가 0이어야 한다 | 매니페스트 검증 실패 |
| roles/platforms 원본 대조 | 매니페스트 `roles`와 역할별 `platforms`는 아래 61종 표와 정확히 같아야 한다. 기본값 규칙은 없다 | 매니페스트 검증 실패 |
| read_only 대조 | 매니페스트 `read_only_semantics`는 6장 대응표와 같아야 하며 표에 없는 모듈은 선언할 수 없다 | 매니페스트 검증 실패 |
| platforms×roles | `roles`에 있는 역할은 `platforms` 해당 키가 비어 있지 않아야 하고, `roles`에 없는 역할은 `platforms` 해당 키가 빈 목록이어야 한다 | 매니페스트 검증 실패 |
| depends_on for_role | `build_when.for_role`은 `depends_on.for_role`과 같아야 한다 | 매니페스트 검증 실패 |

규칙:

- `id`와 `extension_id`는 한 번 배포되면 재사용·변경 금지. 폐기 모듈은 tombstone으로 남긴다. 코어 프로토콜에 남는 tombstone ID와 실제 모듈 코드의 경계를 매니페스트가 명시한다.
- 의존 의미론: `depends_on`은 역할 단위다(`for_role`). 예: `app.remote` 컨트롤러 역할은 `core.capture-encode`에 의존하지 않고, 호스트 역할만 의존한다. `display.virtual` 컨트롤러 역할은 `display.topology`에 의존하지 않는다. 폐쇄는 (모듈, 역할) 노드 그래프로 계산한다. 빌드 조건(`build_when`)과 런타임 조건(`runtime_when`)을 분리한다. 예: `core.input → usb.dock`은 Windows 호스트 빌드 조건이고, `media.mic → usb.dock`은 Windows 호스트 빌드 조건 + USB 경로 런타임 조건이다. 빌드 폐쇄는 `build_when`만으로 계산하므로 Windows 호스트 빌드는 dock을 포함한다. 런타임 조건은 `dependency_unavailable` 발화와 자원 개시에만 쓴다. 조건 값 어휘는 enum으로 고정한다(P4).
- 프로필 시드와 역할 포함 규칙: 포함 단위는 (모듈, 역할) 쌍이다. 매니페스트 `role_code_paths`가 역할별 코드 경계를 선언하고 산출물 검사는 이 경로의 심볼·문자열을 검사한다. 시드 계산 순서: 프로필 시드 열거 → 플랫폼 필터(61종 표) → 단계 필터(신규 모듈만, 부록 H 진입표) → 부록 H 역할별 의존 폐쇄. 단계 필터는 신규 모듈에만 적용하고 기존 모듈에는 적용하지 않는다. 프로필·역할 대응: full=Host+Controller+Local, controller=Controller+Local, agent=Agent, relay=Relay+Server, web-console=Controller+Local+Server. 단계 전진은 릴리스 게이트에서 아래 프로필 단계표의 현재 단계를 갱신해 선언한다.
  - `full`: Relay/Server 전용 모듈(`server.relay`, `server.codes`, `server.limits`, `server.web-console`, `account.fleet`, `policy.org`, `audit.collect`, `relay.managed`)을 제외한 전 모듈의 Host·Controller·Local 역할. `console.tv`는 Android에서만, `console.web`은 Web에서만 플랫폼 필터를 통과한다. 신규 모듈은 진입표에서 full로 지정되고 단계에 도달한 것만 포함한다.
  - `controller`: `core.proto`(Controller), `core.link`(Controller), `core.controller`, `core.identity`(Controller), `core.ui-shell`(Local) + Optional의 Controller 역할(진입표에서 full/agent 전용으로 지정된 신규 모듈 제외, 진입표가 시드 규칙보다 우선) + 진입표 controller 지정 신규 모듈(단계 도달 시) + 로컬 전용 Optional(`devices.address-book`, `system.update`) + Platform UI 계열 Local 역할(`system.tray`, `system.autostart`, `system.popout`, `system.wallpaper` — 플랫폼 조건은 61종 표의 local 값이며 플랫폼 필터로 제외되면 시드에서도 빠진다) + 폐쇄. Shared는 역할 단위로만 끌어온다. 호스트 Core(`core.host`, `core.input`, `core.capture-encode`)는 포함하지 않는다.
  - `agent`: 아래 agent 시드 표. agent 세션은 데스크톱 화면 세션이 아니라 terminal 단독 세션(SessionMode::Terminal)과 `files.manager`·`net.port-forward` 단독 모듈 세션(SessionMode::ModuleStandalone)만 성립한다. M1 agent 프로필은 terminal 단독이며 `agent.headless`는 M5 진입 전까지 시드에 없고, media.audio·session.diagnostics는 agent 시드에 포함하지 않는다. 따라서 agent 폐쇄에 `core.capture-encode`·`core.input`·`display.topology`를 포함하지 않으며, `core.host`(Agent)는 세션·판정·감사 코어만 제공한다. agent 시드 표의 모든 모듈은 7장 61종 표와 부록 H의 실재 모듈이며, `core.identity`는 부록 H 자기 행을 가진다.
  - `relay`: `server.relay`, `server.codes`, `server.limits`(Relay) + 진입표 relay 지정 모듈(단계 도달 시, Server 역할) + 폐쇄(`core.proto`(Relay), `core.link`(Relay) — Relay 역할의 코드 경계는 `role_code_paths.relay`가 선언하는 wire/udp 경로뿐이다). `server.web-console`은 relay가 아니라 web-console 프로필 소속이다.
  - `web-console`: `core.proto`(Controller), `core.link`(Controller), `core.controller`, `console.web`(Local), `server.web-console`(Server) + 웹 콘솔이 실제 제공하는 Optional의 Controller 역할인 `media.audio`·`clipboard.text-image`·`clipboard.files` + 폐쇄(`media.opus`·`clipboard.backend`의 Controller 역할) + 진입표 web-console 지정 모듈(단계 도달 시). `core.identity`·`core.ui-shell`은 포함하지 않는다. 근거: docs/deploy.md 42행(웹 콘솔은 소리·클립보드를 제공한다고 명시), client/src/components/SessionView.tsx의 웹 전용 파일 붙여넣기 안내, crates/rete-link/src/console.rs의 Connect(clipboard 옵션)·OfferFiles·RemoteList 명령.
  - 테스트 빌드: full에서 대상 모듈의 양쪽 역할을 제외한다.

  agent 시드 표:

  | 구분 | 모듈 (Agent 역할) |
  |---|---|
  | 기존 | `core.host`, `core.proto`, `core.link`, `core.identity`, `terminal` |
  | 신규(단계 도달 시) | `files.manager`, `net.port-forward`, `automation.mcp`, `agent.headless` |

- 프로필 단계표 (단계 값 원본):

  | 프로필 | 현재 단계 | 단계 도달 판정 |
  |---|---|---|
  | `full` | M2 | 부록 H 진입표의 진입 단계 ≤ 현재 단계인 신규 모듈만 시드 포함 |
  | `controller` | M2 | 위와 같음 |
  | `agent` | M2 | 위와 같음 |
  | `relay` | M2 | 위와 같음 |
  | `web-console` | M2 | 위와 같음 |

모듈별 kind·roles·platforms 표 (동결, 61종 전수: 기능 60종 무료 + 유료 상품 1종 `ui.branding`). 매니페스트 `kind`·`roles`·역할별 `platforms`의 단일 원본이며 기본값·산문 규칙으로 대체할 수 없다. 표에 없는 역할의 `platforms` 키는 빈 목록이다. `system.maintenance`의 uninstall 기능만 Macos이며 나머지 기능은 표의 플랫폼 전체에서 동작한다.

| 모듈 | kind | roles | platforms |
|---|---|---|---|
| `core.proto` | Core | Host, Controller, Relay, Agent, Local, Server | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web], relay=[Server], agent=[Windows,Macos,Linux], local=[Windows,Macos,Linux], server=[Server] |
| `core.link` | Core | Host, Controller, Relay, Agent, Local, Server | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web], relay=[Server], agent=[Windows,Macos,Linux], local=[Windows,Macos,Linux], server=[Server] |
| `core.host` | Core | Host, Agent | host=[Windows,Macos,Linux,Android,Ios], agent=[Windows,Macos,Linux] |
| `core.controller` | Core | Controller | controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `core.identity` | Core | Host, Controller, Agent | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios], agent=[Windows,Macos,Linux] |
| `core.input` | Core | Host | host=[Windows,Macos,Linux,Android,Ios] |
| `core.capture-encode` | Core | Host | host=[Windows,Macos,Linux,Android,Ios] |
| `core.ui-shell` | Core | Local | local=[Windows,Macos,Linux,Android,Ios] |
| `usb.dock` | Shared | Host | host=[Windows,Linux] |
| `codec.riv` | Shared | Host, Controller | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `media.opus` | Shared | Host, Controller, Agent | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web], agent=[Windows,Macos,Linux] |
| `display.topology` | Shared | Host | host=[Windows,Macos,Linux] |
| `clipboard.backend` | Shared | Host, Controller | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `session.diagnostics` | Shared | Host, Controller, Agent | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web], agent=[Windows,Macos,Linux] |
| `media.metal-decode` | Shared | Controller | controller=[Macos] |
| `media.audio` | Optional | Host, Controller, Agent | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web], agent=[Windows,Macos,Linux] |
| `media.mic` | Optional | Host, Controller | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios] |
| `media.camera` | Optional | Host, Controller | host=[Windows,Linux], controller=[Windows,Macos,Linux] |
| `input.gamepad` | Optional | Host, Controller | host=[Windows,Linux], controller=[Windows,Macos,Linux,Android,Ios] |
| `display.virtual` | Optional | Host, Controller | host=[Windows,Macos], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `display.privacy` | Optional | Host, Controller | host=[Windows,Macos], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `display.extension` | Optional | Host, Controller | host=[Windows,Macos], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `app.remote` | Optional | Host, Controller | host=[Windows], controller=[Windows,Macos,Linux,Android,Ios] |
| `session.annotation` | Optional | Host, Controller | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `clipboard.text-image` | Optional | Host, Controller | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `clipboard.files` | Optional | Host, Controller | host=[Windows,Macos,Linux,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `terminal` | Optional | Host, Controller, Agent | host=[Windows,Macos,Linux], controller=[Windows,Macos,Linux,Android,Ios,Web], agent=[Windows,Macos,Linux] |
| `session.view-only` | Optional | Host | host=[Windows,Macos,Linux,Android,Ios] |
| `session.device-action` | Optional | Host | host=[Windows,Macos,Linux,Android,Ios] |
| `session.host-mute` | Optional | Host | host=[Windows,Macos,Linux,Android,Ios] |
| `session.direct` | Optional | Host, Controller | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `console.web` | Optional | Local | local=[Web] |
| `console.tv` | Optional | Local | local=[Android] |
| `devices.address-book` | Optional | Local | local=[Windows,Macos,Linux,Android,Ios] |
| `system.update` | Optional | Local | local=[Windows,Macos,Linux] |
| `system.tray` | Platform | Local | local=[Windows,Macos,Linux] |
| `system.autostart` | Platform | Local | local=[Windows,Macos] |
| `system.wallpaper` | Platform | Local | local=[Windows,Macos,Linux] |
| `system.popout` | Platform | Local | local=[Windows,Macos,Linux] |
| `system.awdl` | Platform | Host | host=[Macos] |
| `system.power` | Platform | Host | host=[Windows,Macos] |
| `host.winsvc` | Platform | Host | host=[Windows] |
| `system.maintenance` | Platform | Local | local=[Windows,Macos,Linux] |
| `platform.capture-backends` | Platform | Host | host=[Windows,Macos,Linux] |
| `server.relay` | Server | Relay | relay=[Server] |
| `server.codes` | Server | Relay | relay=[Server] |
| `server.limits` | Server | Relay | relay=[Server] |
| `server.web-console` | Server | Server | server=[Server] |
| `account.fleet` | Server | Server | server=[Server] |
| `policy.org` | Server | Server | server=[Server] |
| `audit.collect` | Server | Server | server=[Server] |
| `files.manager` | Optional | Host, Controller, Agent | host=[Windows,Macos,Linux,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web], agent=[Windows,Macos,Linux] |
| `automation.cli` | Optional | Local | local=[Windows,Macos,Linux] |
| `automation.mcp` | Optional | Local, Agent | local=[Windows,Macos,Linux], agent=[Windows,Macos,Linux] |
| `net.port-forward` | Optional | Host, Controller, Agent | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web], agent=[Windows,Macos,Linux] |
| `session.recording` | Optional | Host, Controller | host=[Windows,Macos,Linux,Android,Ios], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `ops.wall` | Optional | Controller | controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `ops.power` | Optional | Host, Controller | host=[Windows,Macos], controller=[Windows,Macos,Linux,Android,Ios,Web] |
| `relay.managed` | Server | Server | server=[Server] |
| `agent.headless` | Optional | Agent | agent=[Windows,Macos,Linux] |
| `ui.branding` | Optional | Local | local=[Windows,Macos,Linux] |

매니페스트 잔여 필드 동결 (61종 표와 함께 원본). 아래 규칙으로 전 모듈 값이 결정되며 규칙 밖 값은 매니페스트 검증 실패다.

| 필드 | 동결 규칙 |
|---|---|
| `entitlement` | `ui.branding`만 값이 있다(상품 grant 값 `ui.branding`). 나머지 60종은 `None`이며 4층 검사 없이 항상 통과한다(무료, 2026-12-23 결정). `ui.branding`의 4층 판정과 상품 토큰 규칙은 PRD-3 10장이 원본이다. 방향 분리, tier, 방향별 주체 구분은 두지 않는다. |
| `sharing` | `media.mic`, `display.privacy`, `display.virtual`만 Exclusive, 나머지는 Shared |
| `default_enabled` | Core/Shared/Platform=true, Optional 중 기존=true·신규=false(`ui.branding` 포함), Server=false |
| `session_modes` | `terminal`=[Terminal], `app.remote`=[Application], `display.extension`=[Desktop, Extension], `session.view-only`=[ViewOnly], `session.device-action`=[DeviceAction], `media.audio`=[Desktop, ViewOnly, Extension], `session.direct`=[Desktop, Terminal, Application, ViewOnly, Extension], `media.mic`=[Desktop, Extension], `input.gamepad`=[Desktop, Extension], `session.host-mute`=[Desktop, Extension], `files.manager`·`net.port-forward`=[Desktop, ModuleStandalone], `clipboard.text-image`·`clipboard.files`=[Desktop, Application, Extension], 나머지는 빈 목록이다. 빈 목록의 의미는 Desktop만 허용 하나로 고정한다. 세션 모드 게이트 적용 대상은 Host 또는 Controller 역할을 선언한 Optional 모듈뿐이며, Core/Shared/Platform/Server kind와 Local·Agent 전용 모듈은 게이트 대상이 아니다(빈 목록이어도 Desktop 전용으로 해석하지 않는다). 정책은 선언된 모드 안에서만 좁힐 수 있고 선언 밖 모드를 열 수 없다. ModuleStandalone은 데스크톱 세션 없이 envelope 모듈 하나를 여는 단독 모드이며(SESSION 2 append, wire 값·blind 협상·허용 매트릭스 원본은 PRD-2 8장), 도입은 2026-12-23 승인됐다. 2026-12-23 코드 대조 근거: `media.audio`는 보기 전용에서 허용되고(crates/rete-link/src/host/session.rs:197-203) 클라이언트 Audio 처리에 모드 가드가 없다(client/src-tauri/src/host/session.rs:1253). `session.direct`는 DeviceAction에서만 시작하지 않는다(crates/rete-link/src/host/streams.rs:502). `session.host-mute`는 보기 전용만 막고 입력 주입기가 있는 모드에서 허용된다(client/src-tauri/src/host/session.rs:1070, 1260-1263). `session.annotation`은 보기 전용·확장 모드를 가드로 막고 Confirm 뒤에만 동작한다(client/src-tauri/src/host/session.rs:849-860, 1106). Application 모드는 Windows 호스트만 받으며(client/src-tauri/src/host/gate.rs:170-173, 그 밖은 crates/rete-link/src/secure.rs:765의 기본값 false로 거부) 전용 처리부가 Input·Settings·View·Keyframe·ClipboardFiles와 창 선택·크기 요청만 처리하고 Audio·HostMute·Privacy·Annotate·Mic·Camera는 무시한다(client/src-tauri/src/host/application.rs). 그래서 이 모듈들은 Application을 선언하지 않는다. Extension 모드의 mic·gamepad는 2026-12-23 결정으로 허용한다. gamepad 입력은 view가 비어 있을 때만 막히고(client/src-tauri/src/host/session.rs:1178), mic는 입력 주입기가 있으면 허용된다(crates/rete-link/src/host/session.rs:511, client/src-tauri/src/host/session.rs:1180). mic는 Extension에서도 위험 모듈 규칙(정책·승인·감사·독점 점유)을 Desktop과 똑같이 적용한다. camera는 Extension에서 막히므로 Desktop만 둔다(client/src-tauri/src/host/session.rs:1181). |
| `policy_tags` | 태그→모듈 대응표 원본은 PRD-3 9장 평가와 합성 절이며, 매니페스트 값은 그 표의 역방향이다: shell=`terminal`·`automation.cli`·`automation.mcp`, file-transfer=`clipboard.files`·`files.manager`, network=`net.port-forward`·`session.direct`, capture=`media.camera`·`media.mic`·`session.recording`, input=`input.gamepad`·`usb.dock`. 표에 없는 모듈은 빈 목록이며, 이 표와 다른 태그 선언은 매니페스트 검증 실패다 |
| `permissions[]` | 선언 권한 집합이 있는 모듈은 그 권한마다, 모듈 roles에 포함되고 Permission 표 선언 가능 역할에 있으며 (permission, platform, role) 셀이 `—`가 아닌 (platform, role) 조합 전부를 선언한다. 부분집합 선언은 금지하며 누락·초과 조합은 매니페스트 검증 실패다. 항목 정규형(동결): 권한마다 역할별 항목 1개, `roles`는 단일 역할만 담고, `platforms`는 그 역할의 유효 플랫폼 전부를 Platform enum 순서로 나열하며, 항목 순서는 Permission enum 순서 다음 Role enum 순서다. 유효 조합이 0인 역할은 항목을 생략한다(빈 platforms 항목 금지). 정규형이 아닌 항목 분리는 검증 실패다. platforms는 61종 표의 해당 역할 platforms를 넘을 수 없다. Agent 역할은 Permission 표에서 Host와 같은 OS 권한 요구로 선언한다(선언 가능 역할에 Agent가 있는 권한만). 선언 권한 집합: `media.mic`/`media.audio`=Microphone, `media.camera`=Camera, `core.capture-encode`=ScreenCapture, `core.input`=InputInjection+Accessibility, `display.virtual`=DriverInstall, `system.autostart`=Autostart, `clipboard.files`/`files.manager`=FileAccess, `core.host`/`server.relay`=NetworkListen, 그 외는 빈 목록 |
| `protocol` | 광고 모듈만 선언한다. extension_id는 PRD-2 부록 C, wire 범위·lanes·max_frame_bytes·queue_bytes·drop_policy·max_subsessions 수치는 PRD-2 부록 G 모듈별 protocol 수치표가 원본이다. 비광고·tombstone은 None |
| `max_datagram_rate_per_sec` | `media.mic`만 `Some(100)`, 나머지 60종은 `None`. 단위는 초당 데이터그램 수이며 `0`은 금지한다. 100은 `AUDIO_FRAME_MS=20`의 명목 50 데이터그램/초에 2배 여유를 둔 M1 안전 기본값이고 `datagram::MAX=1000` 바이트 기준 최대 100 kB/s다(PRD-3 15.2 선언 요구의 M1 errata) |
| `role_code_paths` | 소유 단위는 정규화된 repo 상대 경로다. 중괄호 문자열 선언은 금지하고 전개한 경로를 각각 선언하며, glob(`*`)은 패턴 그대로 선언하되 디렉터리는 말미 `/`로 표기한다. 정규화: 축약 경로는 `client/src-tauri/src/` 기준 상대 경로로 풀고(`host/**` 포함), `link/src/**`는 `crates/rete-link/src/**`로, `metal/**`는 `client/src-tauri/src/metal/**`로 푼다. 맨 파일명(`.rs` 등)은 `client/src-tauri/src/` 기준이며, 예외는 `codec.riv`의 `encoder/mod.rs`=`client/src-tauri/src/host/encoder/mod.rs` 하나뿐이다. 비경로 토큰은 경로로 선언하지 않고 해당 소유 필드(`protocol_variants`·config 키·env 등)에 선언한다: variant 표기(`X::Y`), config 섹션·키, env 이름, 데이터그램 이름, 경로 없는 컴포넌트명(`.tsx` 맨 파일명 포함, 실물은 `core.ui-shell` 컨테이너 잔여), 외부 크레이트명, `사용자:` 이후 나열. 토큰 정의(동결): INVENTORY 현재 위치 셀의 백틱 토큰 전부 + 백틱 없는 variant·컴포넌트·데이터그램 표기 전부이며, 전 토큰이 경로/비경로로 분류돼야 한다. 역할 배정은 접두가 아니라 모듈 roles가 우선한다. 배정 규칙: `**/host/**`=host, `crates/rete-link/src/controller/**`·`client/src/lib/**`=controller, `client/src/`(lib 제외)=local(`core.ui-shell` 컨테이너), `web/**`(`web/src/**` 포함, Rust 서버 코드 auth.rs·http.rs·main.rs)=server, `android/**`=local, `server/src/**`=모듈 roles의 relay/server, `crates/rete-proto/**`와 `crates/rete-link/` 직속·`files/`·`direct/`는 공유 경로다. 배정 역할이 모듈 roles에 없으면 공유 경로로 전 역할에 동일 기재한다. 경로 없는 기존 모듈 2종(`session.diagnostics`, `session.view-only`, INVENTORY 2절 '전용 파일 없음')은 전 역할 빈 목록을 허용하되 비경로 소유 선언이 필수이며, 시드 산출물에 비경로 소유를 포함해 검사한다. 경로 소유가 없는 역할은 빈 목록을 허용한다. exact 동일 경로의 복수 모듈 선언은 공유 허용 목록 15건만 허용한다: `client/src-tauri/src/host/capture/`(core.capture-encode·app.remote), `server/src/broker/`(server.relay·server.limits), `crates/rete-proto/src/files.rs`(core.proto·clipboard.files), `crates/rete-proto/src/terminal.rs`(core.proto·terminal), `client/src-tauri/src/host/gate.rs`(core.host·core.identity), `client/src-tauri/src/console.rs`(core.ui-shell·console.web), `crates/rete-link/src/console.rs`(codec.riv·console.web), `client/src-tauri/src/lib.rs`(core.ui-shell·core.host), `client/src-tauri/src/main.rs`(core.ui-shell·core.host), `client/src-tauri/src/status.rs`(core.ui-shell·core.host), `client/src-tauri/src/desktop_build.rs`(core.ui-shell·core.host), `client/src-tauri/src/feature_status.rs`(core.ui-shell·core.host), `client/src-tauri/src/feature_status/stream.rs`(core.ui-shell·core.host), `client/src-tauri/src/windows_readiness.rs`(core.ui-shell·core.host), `client/src-tauri/src/status/lock_on_end.rs`(core.ui-shell·core.host). 목록에 있으나 실제 중복이 없는 썩은 예외도 검증 실패다. 접두 겹침은 구체 선언이 우선하고 컨테이너 선언은 잔여 파일 소유로 해석한다(잔여 집합은 파일시스템 열거에서 구체 선언을 뺀 것으로 계산한다). agent 키는 공유 경로와 예외 표(`terminal`: `crates/rete-link/src/host/terminal.rs`·`client/src-tauri/src/host/terminal/`, `core.identity`: `client/src-tauri/src/config.rs`·`client/src-tauri/src/host/gate.rs`, `core.host`: `client/src/modules/agent-entry.ts`·`client/src/modules/entries/terminal-agent.tsx`)만 기재하고, host 목록 전체 복사는 `terminal`·`core.identity`만 허용한다. 산출물 검사는 공유 경로를 제외한 전용 경로의 모듈 단위 부재를 검사한다. 검증: 전 모듈 합집합은 INVENTORY 정규화 경로 집합과 양방향 차집합 0건, exact 경로는 파일시스템 실재 대조를 통과해야 하며(M0 시드 동결 시 CI 상시 실행), roles에 없는 역할 키는 빈 목록, 신규 모듈은 진입 단계 도달 전까지 빈 목록을 허용하고 도달 시 선언이 필수다 |

스키마 전 필드 값·기본값 표 (동결, E-03; 61종 표·위 잔여 필드 동결 표와 함께 원본). 위 표에 있는 필드는 위 표의 해당 행이 원본이며 아래 표는 그 참조를 포함해 전 40필드를 열거한다. 아래 "위 표"는 위 잔여 필드 동결 표의 해당 행을 가리킨다. 여기 값 원본 또는 기본값 규칙 밖의 값은 매니페스트 검증 실패다.

| 필드 | 값 원본 또는 기본값 규칙 |
|---|---|
| `schema_version` | 값 원본: 이 절 스키마 버전. M0 값 1 고정, 1이 아니면 검증 실패 |
| `id` | 값 원본: 61종 표의 모듈 ID. 61종 밖·중복 ID 금지 |
| `version` | 값 원본: 모듈 배포 패키지(Cargo.toml 또는 package.json) 버전 SemVer. 패키지 버전이 없는 모듈 시드는 `0.1.0` |
| `kind` | 값 원본: 61종 표 `kind` |
| `depends_on` | 값 원본: 부록 H의 해당 모듈 행. 암묵 의존(`core.proto`·`core.link`)은 선언하지 않는다. 신규 모듈은 진입 단계 전 빈 목록 허용(시드는 빈 목록), 진입 단계 도달 시 부록 H 행 필수 |
| `conflicts_with` | 기본값 빈 목록(61종 전부). 선언이 추가되면 모듈 ID만, 중복·자기 참조·`sharing: Exclusive` 중복 금지 |
| `platforms` | 값 원본: 61종 표 역할별 platforms |
| `roles` | 값 원본: 61종 표 roles |
| `entitlement` | 위 표 `entitlement` 행 |
| `sharing` | 위 표 `sharing` 행 |
| `permissions[]` | 위 표 `permissions[]` 행 |
| `protocol` | 위 표 `protocol` 행 |
| `tombstone_extension_id` | 값 원본: PRD-2 부록 C. 광고 제외(tombstone) 14종만 부록 C 배정 번호를 값으로 갖고 나머지 47종(`ui.branding` 포함)은 None |
| `protocol_variants` | 값 원본: INVENTORY 3·4·7절(세션 variant·FileMsg·데이터그램·SessionMode·DeviceAction·Refusal)에서 그 모듈이 소유한 식별자. 없으면 빈 목록. 신규 모듈 진입 전 빈 목록 허용(시드는 빈 목록). 단, M0-05 동결에 따라 `SessionMode::ModuleStandalone`은 `files.manager`·`net.port-forward` 공동 선언으로 시드에 포함한다 |
| `commands` | 값 원본: INVENTORY 5절 Tauri 커맨드 38종의 소유 모듈. 없으면 빈 목록 |
| `config_keys` | 값 원본: INVENTORY 6절 config 키 25종+섹션 7종의 소유 모듈. 없으면 빈 목록 |
| `actions` | 값 원본: INVENTORY 5절 Action 21종의 소유 모듈. 없으면 빈 목록 |
| `advertised_actions` | 값 원본: PRD-2 부록 I. 광고 18종은 부록 I 행의 host·controller 이름 목록 그대로, 비광고·tombstone은 빈 목록 |
| `notice_kinds` | 값 원본: INVENTORY 7절 Notice 9종의 소유 모듈. 없으면 빈 목록 |
| `shared_fields` | 값 원본: INVENTORY 6절 주소록 `[[device]]` 필드 16종의 소유 모듈. 없으면 빈 목록 |
| `provisional_declarations` | 값 원본: PRD-1 4장 경계 애매 4건의 소유 모듈·식별자 표(E-02 원본). 소유 모듈만 해당 식별자를 넣고 나머지는 빈 목록 |
| `read_only_semantics` | 값 원본: 6장 `read_only` 의미 대응표. 표에 있는 모듈만 그 값, 표에 없는 모듈은 None |
| `advertise_priority` | 광고 모듈(`protocol`이 있고 tombstone 아님) 기본값 1, 비광고·tombstone은 0. 동률이면 `extension_id` 오름차순으로 먼저 생략 |
| `session_modes` | 위 표 `session_modes` 행 |
| `coalesce_key` | 전 61종 None. 합성 테스트 모듈 60002(`synthetic-coalesce`)만 `Some("synthetic-coalesce")`이며 PRD-2 부록 G가 원본 |
| `role_code_paths` | 위 표 `role_code_paths` 행 |
| `policy_tags` | 위 표 `policy_tags` 행 |
| `default_enabled` | 위 표 `default_enabled` 행 |
| `settings_schema` | 아래 설정 스키마 필드 절이 원본. 기본값: 설정 스키마 없는 모듈 None, 설정 키 있는 모듈 Some(키 집합은 그 모듈 소유 스칼라 config 키와 같음) |
| `settings_version` | 기본값 0(61종 시드). 값 원본: 설정 스키마 개정 번호. `settings_schema`가 바뀔 때마다 +1. 0보다 크면 `migration` 필수 |
| `data_version` | 기본값 0(61종 시드). 값 원본: 모듈 데이터 형식 개정 번호. 데이터 형식이 바뀔 때마다 +1. 0보다 크면 `migration` 필수 |
| `migration` | 기본값 None(61종 시드). `settings_version` 또는 `data_version`이 0보다 크면 Some 필수. `MigrationRef.from < to`, `to`는 현재 버전, `path`는 이름 규약 표를 따른다 |
| `data_retention` | 기본값 `KeepOnDisable`(61종 시드). 모듈 작업 게이트에서 `DeleteOnDisable` 또는 `KeepDays(u32)`(1 이상) 선언 가능. 0일 금지 |
| `shared_data` | 기본값 빈 목록(61종 시드). 값 원본: 모듈이 선언하는 `SharedDataId`(주소록·페어링·레이아웃 등). 중복 금지 |
| `assets` | 기본값 빈 목록(61종 시드). 선언 시 이름 규약 표를 따르고 플랫폼은 모듈 platforms 안이어야 한다 |
| `services` | 기본값 빈 목록(61종 시드). 선언 시 이름 규약 표를 따르고 플랫폼은 모듈 platforms 안이어야 한다 |
| `ui_surfaces` | 기본값 빈 목록(61종 시드). 값 원본: registry-driven UI가 선언하는 표면 목록. 중복 금지 |
| `audit_events` | 기본값 빈 목록(61종 시드). 모듈 작업 게이트에서 아래 감사 이벤트 대응표의 `AuditEventKind`만 선언, 중복 금지. 체인 앵커(10)는 선언 금지 |
| `lifecycle_hooks` | 기본값 빈 목록(61종 시드). 중복 금지 |
| `max_datagram_rate_per_sec` | 위 표 `max_datagram_rate_per_sec` 행 |

설정 스키마 필드 (동결, E-03). 매니페스트에 `settings_schema: Option<SettingsSchema>`를 신설한다. 형식은 스키마 블록의 `SettingKind`·`SettingsSchema`이며 문자열 옵션 목록이 아니라 타입 있는 스키마만 허용한다(P4).

- 값 원본: 모듈이 소유한 스칼라 config 키(INVENTORY 6절 config 키 25종 중 섹션 7종 제외)가 없으면 None, 있으면 Some이고 `keys`는 그 모듈 소유 스칼라 config 키 전부와 정확히 같아야 한다(누락·초과·중복·섹션 이름 금지). `kind`는 기존 `client/src-tauri/src/config.rs` 필드 타입 대응이다: bool=Bool, 정수=Int{min,max}, 문자열·경로=String{max_bytes:256}, 열거=Enum(값 목록).
- 설정 없는 모듈 규칙: `settings_schema`가 None인 모듈은 설정을 가질 수 없다. 그 모듈에 대한 PRD-3 정책 번들의 고정 설정 키는 미지 키로 번들 거부이며, 모듈 설정 읽기·쓰기와 설정 UI 항목도 없다. Some인 모듈의 고정 설정 키가 `keys`에 없어도 번들 거부다.
- PRD-3 고정 설정 값은 String이므로 `SettingKind`별로 파싱한다: Bool은 `"true"` 또는 `"false"`, Int는 최단 십진수이고 min..=max 안, String은 바이트 길이 max_bytes 이하, Enum은 값 목록 중 하나다. 파싱 실패는 번들 거부다.
- 검증: 위반은 매니페스트 검증 실패(M0-02)이며 설정 스키마 없는 모듈의 설정 선언은 어떤 경로로도 허용하지 않는다.

감사 이벤트 대응표 (동결, E-03 원본; M0-02 소비). PRD-1 `AuditEventKind` 4종(session·module·policy·approval)과 PRD-3 11장 감사 이벤트 값표 11종(0–10)의 대응은 이 표가 원본이며 코드에서 따로 동결하지 않는다.

| PRD-3 값 | 이벤트 | AuditEventKind | 귀속 규칙 |
|---|---|---|---|
| 0 | 세션 시작 | session | 세션 범위 |
| 1 | 세션 종료 | session | 세션 범위 |
| 2 | 모듈 거부 | approval (사유 5 `approval_denied`), 그 외 module | approval 귀속은 사유 코드 5인 경우 하나다 |
| 3 | 정책 적용 | policy | |
| 4 | 모듈 활성화 | module | |
| 5 | 모듈 비활성화 | module | |
| 6 | break-glass | policy | 정책 변경의 즉시 해제 |
| 7 | 상품 판정 실패(`ui.branding` 전용) | module | 모듈 `ui.branding` 전용, 사유 6 또는 7 |
| 8 | 파일·포트 요약 | session | 세션당 집계 |
| 9 | 미확인 핸드셰이크 | session | 세션 전 핸드셰이크 집계 |
| 10 | 체인 앵커 | 없음(저장소 내부 레코드) | 어떤 모듈도 선언하지 않는다 |

- approval 귀속: `approval` 종류는 값 2에서 사유 코드 5(`approval_denied`, PRD-2 부록 G)인 경우에만 매핑한다. 승인 허가·승인 요청은 별도 감사 이벤트 값이 없으며 다른 값은 `approval`로 매핑하지 않는다.
- 상품 판정 실패(7): `module` 종류이며 모듈 필드가 `ui.branding`이고 사유가 6(`entitlement_required`) 또는 7(`entitlement_expired`)일 때만 허용한다. `ui.branding`만 이 이벤트를 선언·발생시킬 수 있고 다른 모듈·다른 사유는 검증 실패다.
- 체인 앵커(10): 어느 `AuditEventKind`에도 속하지 않는 감사 저장소 내부 레코드다. 모듈 필드는 빈 문자열, 사유는 255, 상대 기기·세션 ID는 전부 0이며 어떤 매니페스트의 `audit_events`도 이를 선언하지 않는다.
- 표에 없는 값·값과 종류의 조합은 M0-02 검증 실패이며 코드가 임의 대응을 만들지 않는다. `audit_events` 기본값은 빈 목록이고 모듈 작업 게이트에서 이 표의 종류만 선언한다.

소비자 없는 필드 단계 배정 표 (동결, E-03). 소비자는 필드 값을 읽어 런타임 동작·판정·집행을 정하는 코드다. M0-02 정적 검증·M0-03 코드 생성·M0-04 시드 생성·M0-05 인벤토리 검사는 M0 소비자로 세지 않으며 아래 표에 넣지 않는다. 아래 표가 소비자 없는 필드 전수이고, 표에 없는 필드는 M0 검증·코드 생성·판정 엔진·인벤토리 검사 소비자가 있다.

| 필드·항목 | M0 시드 값 | 소비자 없는 기간 | 첫 소비 단계 | 소비자 |
|---|---|---|---|---|
| `settings_schema` | 설정 스키마 필드 절의 기본값 | M0 | M1 | 정책 번들 검증기(고정 설정 키·값 검증) |
| `settings_version`, `data_version`, `migration` | 0, 0, None | M0–M1 | M2 | 프로필 패키징·모듈 로더(설정·데이터 마이그레이션·롤백) |
| `assets`, `services` | 빈 목록 | M0–M1 | M2 | 설치 프로그램·프로필 교체(자산·서비스 설치·제거) |
| `lifecycle_hooks` | 빈 목록 | M0 | M1(OnEnable·OnDisable·OnPolicyDeny), M4(OnEntitlementExpire) | 모듈 관리자·정책 엔진(M1), 상품 판정기(M4) |
| `data_retention` | `KeepOnDisable`(61종) | M0–M1 | M2 | 모듈 데이터 정리·사용자 삭제 |
| `shared_data` | 빈 목록 | M0 | M1(페어링), M2(주소록·레이아웃) | `core.identity`(M1), `devices.address-book`·`core.controller`(M2) |
| `audit_events` | 빈 목록 | M0 | M1 | 로컬 감사 저장소·이벤트 기록기(M1) |
| `max_datagram_rate_per_sec` | `media.mic`만 `Some(100)` | M0 | M1 | 컨트롤러 마이크 데이터그램 송신 경로(`crates/rete-link/src/controller/session.rs`) |
| 매니페스트 서명 배포·검증 실패 | 스키마 필드 없음(서명 없는 매니페스트) | M0–M1 | M2 | 릴리스 파이프라인·설치 프로그램(검증 실패 시 `temporarily_unavailable` 표시·감사) |

소비자 없는 상태로 시드가 동결되는 항목 목록: `settings_schema`, `settings_version`, `data_version`, `migration`, `assets`, `services`, `lifecycle_hooks`, `data_retention`, `shared_data`, `audit_events`, `max_datagram_rate_per_sec`, 그리고 매니페스트 서명 배포·검증 실패(스키마 필드 없음). 이 항목들은 M0 시드에 위 값으로 동결되고 첫 소비 단계 전까지 필드 삭제·의미 변경을 하지 않는다.

- lifecycle_hooks 결정(2026-12-26, `M2-decision-record.md` D7): M1 소비자(`OnEnable`·`OnDisable`·`OnPolicyDeny`)는 pure dispatch와 host 연결로 M1 요구를 충족한 것으로 수락한다. 따라서 61종 seed manifest의 `lifecycle_hooks` 빈 목록은 M1 결정에 따른 상태이며, 현재 프로덕션 dispatch invocation은 0건이다. 실제 seed 선언은 소비 handler가 존재하는 M2-03에서 수행한다(seed·생성 바인딩·드리프트 검사와 프로덕션 invocation 통합 테스트 포함). M4 `OnEntitlementExpire` 소비는 별도로 유지한다.

- 양쪽 역할 모듈은 `media.audio`, `media.mic`, `media.camera`, `input.gamepad`, `display.virtual`, `display.privacy`, `display.extension`, `app.remote`, `session.annotation`, `clipboard.text-image`, `clipboard.files`, `terminal`, `session.direct`이며 이 중 `terminal`·`media.audio`는 Agent 역할도 선언한다(61종 표). 호스트 전용은 `session.view-only`(강등 정책), `session.device-action`, `session.host-mute`다. 로컬 전용(Local 역할)은 `devices.address-book`, `system.update`, `console.web`, `console.tv`다.
- 순환 금지. `core.capture-encode ↔ codec.riv` 상호 의존은 해소한다: 캡처·인코딩 코어는 코덱 플러그인 인터페이스에만 의존하고, `codec.riv`가 그 인터페이스를 구현하는 쪽으로 단방향화한다. riv가 빠지면 다른 코덱으로 동작한다.
- 제거 폐쇄: 프로필×플랫폼×역할마다 포함 모듈 집합에서 조건부 의존의 전이 폐쇄를 계산한다. Shared 모듈은 폐쇄에 들어올 때만 포함된다. `dependency_unavailable`은 조건이 성립하는데 의존 모듈이 포함되지 않았거나 꺼졌을 때만 발화한다. 의존 모듈의 제약은 의존하는 모듈에 6장 병합 대수로 전파된다.
- `conflicts_with`는 서로 다른 모듈 간 배타 선언에 쓰고, 같은 모듈의 다중 컨트롤러 점유는 `sharing: Exclusive`로 선언한다. mic 점유는 후자다. `conflicts_with`는 동시 활성화 요청 시 먼저 활성화된 쪽이 유지되고 나중 요청은 `module_busy`로 거부된다.
- 검사 오라클: 매니페스트 열거 검사만으로는 자기참조다. full 빌드와 모듈 비활성 테스트 빌드의 산출물 diff(문자열·심볼·의존성)를 독립 오라클로 함께 쓰고, diff에 나타난 식별자가 매니페스트 열거와 허용 목록으로 설명되지 않으면 실패다.
- 매니페스트 서명 배포: 릴리스 서명 키로 서명하고, 검증 실패 시 해당 매니페스트를 적용하지 않으며 `temporarily_unavailable`로 표시하고 감사에 남긴다. 마이그레이션 실패 시 이전 데이터로 롤백하고 모듈을 `temporarily_unavailable`로 둔다. 비활성 모듈의 데이터도 마이그레이션 대상이다. 자산·서비스(드라이버, winsvc 등)는 설치·제거 수명주기를 선언하고, 프로필 교체 시 잔존 자산 제거를 설치 프로그램이 책임진다.
- 권한 목록은 스토어 권한 선언과 대조하는 CI 검사를 통과해야 한다.
- 설정 스키마 없는 모듈은 설정을 가질 수 없다. `settings_version`/`data_version`이 오르면 마이그레이션 경로가 필수이며, 다운그레이드 시 데이터 처리(읽기 전용/백업 후 초기화)를 선언한다.
- 모듈 비활성화는 데이터를 지우지 않는다. 삭제는 `data_retention` 정책과 사용자 명시 동작으로만 한다.
- `sharing`이 `Exclusive`인 모듈(privacy, mic 점유, virtual display 등)은 선점 규칙을, `Shared`는 동시 사용 규칙을 모듈 문서에 명시한다. 한 세션의 즉시 deny는 그 컨트롤러의 하위 세션만 종료하고, 공유 자원 자체를 끄는 것은 호스트 정책만 할 수 있다.


## 부록 H. 역할별 의존 표 (동결)

`depends_on`은 (모듈, for_role) → (대상 모듈, 대상 역할)로 선언한다. 폐쇄 계산 원본은 이 부록이며 인벤토리 `depends_on`과 다르면 이 부록이 우선한다. 폐쇄는 (모듈, 역할) 노드 그래프로 계산하고 계산 순서는 시드 → 플랫폼 필터 → 폐쇄 → 조건 평가다. `build_when` 빈 목록은 무조건이며 필드 생략은 금지한다. 한쪽만 빈 경우 빈 쪽은 전체로 해석한다. platforms와 roles는 AND다. 참조 분리가 안 된 모듈은 빌드 실패로 판정한다. 아래 표에 없는 의존은 없다. 조건 표기 변환 (동결): "X 빌드 조건"=`build_when{platforms:[X], roles:[for_role], for_role}`, "X/Y 빌드 조건"=platforms=[X,Y], "Macos 조건"=platforms=[Macos], "USB 런타임 조건"=`runtime_when=UsbDevicePath`. 조건 없는 행은 build_when 빈 목록(무조건)이다.

표 열 형식 (동결): `모듈`=`ModuleId`, `for_role`=역할 목록(쉼표 구분) 또는 `all`(61종 표의 해당 모듈 roles 전부), `대상 모듈`=`ModuleId` 또는 `none`, `대상 역할`=역할 또는 `각 역할`(for_role 각각과 같음) 또는 `none`, `build_when`=`none`(빈 목록 `{platforms:[],roles:[],for_role:for_role}`로 전개) 또는 `{platforms:[...],roles:[...],for_role:...}`, `runtime_when`=`none` 또는 `UsbDevicePath`, `비고`=자유 문자열(변환기 무시). 역할 이름은 소문자 토큰(host, controller, agent, relay, local, server)이며 Role enum 값 Host, Controller, Agent, Relay, Local, Server에 대응한다. `for_role=all`은 61종 표의 roles로 전개한다. `데스크톱`=Windows/Macos/Linux, `모바일`=Android/Ios다. 의존이 없는 행은 `대상 모듈=none`, `대상 역할=none`, `build_when=none`, `runtime_when=none`이다. `build_when`이 `none`이 아니면 platforms와 roles는 AND이며 roles에는 해당 for_role만 넣는다. 기계 변환 검사기는 표의 각 행을 이 열 형식으로 파싱해 depends_on으로 변환하며, 열 수·토큰·역할·플랫폼 Enum 위반이나 표 밖 조건 산문이 1건 이상이면 빌드 실패다.

역할 분해 예외는 다음 전부다: `core.ui-shell`(Local)→`core.controller`(Controller), `console.web`(Local)→`core.controller`(Controller), `console.tv`(Local)→`core.controller`(Controller), `server.web-console`(Server)→`console.web`(Local). 그 외 의존의 대상 역할은 의존하는 모듈의 역할과 같다.

| 제외된 의존 상황 | 판정 |
|---|---|
| build_when 조건이 해당 플랫폼·역할에서 거짓 | 의존을 폐쇄에서 제외하고 모듈은 허용한다. 참조 분리를 요구하며 `dependency_unavailable`을 발화하지 않는다 |
| build_when 조건이 참인데 의존 모듈이 프로필 제외·런타임 꺼짐 | `dependency_unavailable`로 거부한다 |
| runtime_when 조건이 거짓 | 의존을 개시하지 않고 모듈은 허용한다 |
| runtime_when 조건이 참인데 의존 모듈이 꺼짐 | `dependency_unavailable`로 거부한다 |

| 모듈 | for_role | 대상 모듈 | 대상 역할 | build_when | runtime_when | 비고 |
|---|---|---|---|---|---|---|
| `media.audio` | host | `media.opus` | host | none | none | |
| `media.audio` | controller | `media.opus` | controller | none | none | |
| `media.audio` | agent | `media.opus` | agent | none | none | |
| `media.mic` | host | `media.opus` | host | none | none | |
| `media.mic` | host | `usb.dock` | host | {platforms:[Windows],roles:[host],for_role:host} | UsbDevicePath | |
| `media.mic` | controller | `media.opus` | controller | none | none | |
| `media.camera` | host | `usb.dock` | host | {platforms:[Windows,Linux],roles:[host],for_role:host} | none | |
| `media.camera` | controller | none | none | none | none | |
| `input.gamepad` | host | `usb.dock` | host | {platforms:[Windows,Linux],roles:[host],for_role:host} | none | |
| `input.gamepad` | controller | none | none | none | none | |
| `display.virtual` | host | `display.topology` | host | none | none | |
| `display.virtual` | controller | none | none | none | none | |
| `display.privacy` | host | `display.topology` | host | none | none | |
| `display.privacy` | controller | none | none | none | none | |
| `display.extension` | host | `display.topology` | host | none | none | |
| `display.extension` | controller | none | none | none | none | |
| `app.remote` | host | `core.capture-encode` | host | none | none | |
| `app.remote` | controller | none | none | none | none | |
| `clipboard.text-image` | host | `clipboard.backend` | host | none | none | |
| `clipboard.text-image` | controller | `clipboard.backend` | controller | none | none | |
| `clipboard.files` | host | `clipboard.backend` | host | none | none | |
| `clipboard.files` | controller | `clipboard.backend` | controller | none | none | |
| `terminal` | host | `core.identity` | host | none | none | |
| `terminal` | controller | `core.identity` | controller | none | none | |
| `terminal` | agent | `core.identity` | agent | none | none | |
| `core.host` | host | `display.topology` | host | {platforms:[Windows,Macos,Linux],roles:[host],for_role:host} | none | |
| `core.host` | agent | none | none | none | none | topology·capture·input 제외 |
| `core.capture-encode` | host | `display.topology` | host | {platforms:[Windows,Macos,Linux],roles:[host],for_role:host} | none | |
| `core.input` | host | `usb.dock` | host | {platforms:[Windows],roles:[host],for_role:host} | none | |
| `server.web-console` | server | `console.web` | local | none | none | |
| `console.web` | local | `core.controller` | controller | none | none | |
| `console.tv` | local | `core.controller` | controller | none | none | |
| `core.ui-shell` | local | `core.controller` | controller | none | none | |
| `session.direct` | host | `core.link` | host | none | none | |
| `session.direct` | controller | `core.link` | controller | none | none | |
| `clipboard.backend` | host | `core.proto` | host | none | none | |
| `clipboard.backend` | controller | `core.proto` | controller | none | none | |
| `session.diagnostics` | host | `core.link` | host | none | none | |
| `session.diagnostics` | controller | `core.link` | controller | none | none | |
| `session.annotation` | host | `core.host` | host | none | none | |
| `session.annotation` | host | `platform.capture-backends` | host | {platforms:[Windows,Macos,Linux],roles:[host],for_role:host} | none | host 데스크톱 |
| `session.annotation` | controller | `core.controller` | controller | none | none | |
| `core.controller` | controller | `codec.riv` | controller | none | none | 디코더 |
| `core.controller` | controller | `session.diagnostics` | controller | none | none | 수신 측 |
| `core.controller` | controller | `media.metal-decode` | controller | {platforms:[Macos],roles:[controller],for_role:controller} | none | |
| `files.manager` | host | `core.link` | host | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `files.manager` | controller | `core.link` | controller | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `net.port-forward` | host | `core.link` | host | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `net.port-forward` | controller | `core.link` | controller | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `session.recording` | host | `core.link` | host | none | none | 신규 M6, 진입 단계 전 시드 제외 |
| `session.recording` | controller | `core.link` | controller | none | none | 신규 M6, 진입 단계 전 시드 제외 |
| `ops.wall` | controller | `core.link` | controller | none | none | 신규 M6, 진입 단계 전 시드 제외 |
| `ops.power` | host | `system.power` | host | none | none | 신규 M6, 진입 단계 전 시드 제외 |
| `ops.power` | host | `core.link` | host | none | none | 신규 M6, 진입 단계 전 시드 제외 |
| `ops.power` | controller | `core.link` | controller | none | none | 신규 M6, 진입 단계 전 시드 제외 |
| `media.opus` | all | none | none | none | none | host/controller/agent |
| `codec.riv` | host,controller | none | none | none | none | 코덱 플러그인 인터페이스 구현 |
| `media.metal-decode` | controller | none | none | none | none | Macos 조건 |
| `automation.cli` | local | `core.proto` | local | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `automation.mcp` | local | `core.proto` | local | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `automation.mcp` | agent | `core.proto` | agent | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `agent.headless` | agent | `core.proto` | agent | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `account.fleet` | server | `core.proto` | server | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `policy.org` | server | `core.proto` | server | none | none | 신규 M5, 진입 단계 전 시드 제외 |
| `audit.collect` | server | `core.proto` | server | none | none | 신규 M3, 진입 단계 전 시드 제외 |
| `relay.managed` | server | `core.proto` | server | none | none | 신규 M6, 진입 단계 전 시드 제외 |
| `ui.branding` | local | `core.ui-shell` | local | none | none | 신규 M4, 진입 단계 전 시드 제외 |
| `core.identity` | all | none | none | none | none | 자기 행, 암묵 의존 제외 |
| `system.power` | host | none | none | none | none | |
| `platform.capture-backends` | host | none | none | none | none | |
| `usb.dock` | host | none | none | none | none | Shared, 호스트 역할만 존재. 컨트롤러 폐쇄에 들어가지 않는다 |
| `display.topology` | host | none | none | none | none | Shared, 호스트 역할만 존재. 컨트롤러 폐쇄에 들어가지 않는다 |
| `session.view-only` | all | none | none | none | none | 암묵 의존 제외 |
| `session.device-action` | all | none | none | none | none | 암묵 의존 제외 |
| `session.host-mute` | all | none | none | none | none | 암묵 의존 제외 |
| `devices.address-book` | all | none | none | none | none | 암묵 의존 제외 |
| `system.update` | all | none | none | none | none | 암묵 의존 제외 |
| `system.tray` | all | none | none | none | none | 암묵 의존 제외 |
| `system.autostart` | all | none | none | none | none | 암묵 의존 제외 |
| `system.wallpaper` | all | none | none | none | none | 암묵 의존 제외 |
| `system.popout` | all | none | none | none | none | 암묵 의존 제외 |
| `system.awdl` | all | none | none | none | none | 암묵 의존 제외 |
| `host.winsvc` | all | none | none | none | none | 암묵 의존 제외 |
| `system.maintenance` | all | none | none | none | none | 암묵 의존 제외 |
| `server.relay` | all | none | none | none | none | 암묵 의존 제외 |
| `server.codes` | all | none | none | none | none | 암묵 의존 제외 |
| `server.limits` | all | none | none | none | none | 암묵 의존 제외 |

- 암묵 의존(동결, 표 행 아님): 모든 모듈·전 역할의 같은 역할 `core.proto`·`core.link` 의존은 암묵으로 간주해 폐쇄에서 제외하되(두 모듈 모두 전 역할 노드가 61종 표에 존재한다) 산출물 검사 허용 목록에는 명시한다. 명시 행이 있는 쌍은 명시 행이 우선한다. 그 외 의존은 표에 없으면 없는 것이다.

신규 모듈 진입표 (원본). 시드는 7장 단계표의 현재 단계에 도달한 행만, 지정 프로필에 한해 포함한다. kind·roles는 7장 61종 표와 같아야 한다.

| 모듈 | kind | roles | 진입 단계 | 프로필 |
|---|---|---|---|---|
| `audit.collect` | Server | Server | M3 | relay, web-console |
| `files.manager` | Optional | Host, Controller, Agent | M5 | full, controller, agent |
| `net.port-forward` | Optional | Host, Controller, Agent | M5 | full, controller, agent |
| `automation.cli` | Optional | Local | M5 | full |
| `automation.mcp` | Optional | Local, Agent | M5 | full, agent |
| `agent.headless` | Optional | Agent | M5 | agent |
| `account.fleet` | Server | Server | M5 | relay, web-console |
| `policy.org` | Server | Server | M5 | relay, web-console |
| `session.recording` | Optional | Host, Controller | M6 | full, controller |
| `ops.wall` | Optional | Controller | M6 | full, controller |
| `ops.power` | Optional | Host, Controller | M6 | full, controller |
| `relay.managed` | Server | Server | M6 | relay, web-console |
| `ui.branding` | Optional | Local | M4 | full, controller |

`role_code_paths: {host: [경로], controller: [경로], relay: [경로], agent: [경로], local: [경로], server: [경로]}`는 매니페스트 스키마 필드다.

