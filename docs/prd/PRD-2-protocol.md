# PRD-2: Rete Capability 프로토콜

- 정본: 이 저장소의 PRD-1·2·3과 PRD-rest-categories.md. PRD-modularization.md(Draft 2.0, 2026-12-22 분리)는 유실로 처리한다(2026-12-23).
- 게이트 결정 G1~G8 유지. 개명은 2026-12-27 리브랜딩 게이트에서 Rete로 전면 수행했다(사용자 지시 `개명 rrgo`; 상표·스토어 확인 유예). wire·persisted·OS·빌드·업데이트 식별자를 모두 legacy 예외 없이 Rete 이름으로 치환했으며 `rete/1`·`rete-direct/1`과 Noise 문자열도 Rete 이름이다.

## 8. Capability 프로토콜

### 호환 정책과 매트릭스 (G3)

capability 도입 버전에서 `SESSION_VERSION`을 1→2로 올린다. 혼합 버전은 명시적으로 거부하고 업그레이드 안내를 표시한다. 이 명시 거부는 기존 필드 값이 구 디코더로 읽히는 intro 방향에 한정된다. 호스트는 intro 전체를 먼저 디코딩한 뒤 버전을 비교한다. "구버전과 코어 세션 유지"는 약속하지 않는다. appended CBOR 필드를 구버전 디코더가 건너뛰는지 실측하는 스파이크가 통과하면, 그때 호환 범위를 넓히는 개정으로만 부활시킨다.

| 컨트롤러 \ 호스트 | 구버전 (SESSION 1) | 신버전 (SESSION 2) |
|---|---|---|
| 구버전 (SESSION 1) | 기존 동작 | 명시 거부 + 업그레이드 안내 |
| 신버전 (SESSION 2) | 명시 거부 + 업그레이드 안내 | capability 협상, 모듈별 판정 |

- **명시 거부의 성립 조건**: 현 인코딩은 CBOR 배열 구조체이고 첫 필드는 `version: u16` 스칼라다. 첫 필드를 범위 구조체로 교체하면 구 디코더가 타입 불일치로 malformed를 반환하므로 금지한다. 설계는 다음과 같다. ①첫 필드 스칼라 `version`을 유지하고, 스칼라 값은 내가 말할 수 있는 최소 세대다(범위 [2,3]이면 2, [3,4]이면 3). ②지원 범위 `{session_min, session_max}`와 capability 광고는 뒤에 `Option` 필드로 append한다(기존 `extension_position` append 선례와 같은 방식). ③구 호스트는 intro를 디코딩한 뒤 `version != 1` 검사에서 `Refusal::Incompatible` verdict를 만들고, 구 컨트롤러는 verdict의 스칼라 버전을 읽고 `Refusal` 없이 `Problem::PeerIncompatible`로 끝난다(secure.rs:692-697). ④범위 협상은 신-신 사이에서만 append 필드로 수행한다. 구 디코더가 신 바이트를 받아 malformed가 아닌 종료로 끝나는지 **golden-bytes 테스트**로 M0 게이트에서 검증한다. 방향별 기대 결과가 다르다: intro 방향은 호스트의 `Refusal::Incompatible` verdict, verdict 방향은 구 컨트롤러의 `PeerIncompatible`이다.
- append 필드 배정과 격리: `ControllerIntro`는 n(10)=`session_range: Option<[min, max]>`, n(11)=`capabilities: Option<bytes>`다. `HostVerdict`는 n(2)=`selected_session_version: Option<u16>`, n(3)=`capabilities: Option<bytes>`다. capability 광고는 opaque bytes로 실어 별도로 디코딩한다. 광고 디코딩 실패는 광고 전체만 거부하고(`peer_unsupported`로 취급) intro/verdict 자체는 살린다. 광고 파싱은 admission 판정 뒤에 수행하고, 4KiB 상한 초과 광고는 파싱 없이 거부한다. append 인코딩 동결(M0-22에서 구 디코더 호환 확인. minicbor derive는 끝쪽 None을 자르므로 직접 쓴 인코더가 필요하다): 신 송신자는 `ControllerIntro` 배열 길이를 항상 12, `HostVerdict` 배열 길이를 항상 4로 유지한다. 없는 append 필드는 꼬리를 자르지 않고 CBOR null로 싣는다(둘 다 없으면 null·null, 하나만 있으면 다른 하나는 null). 기존 `privacy`(n(6))·`mode`(n(7))의 `skip_if`는 신 송신자에게 적용하지 않고 기본값(`false`·Desktop)도 명시 인코딩해 뒤 필드 위치를 고정한다. 짧은 배열(구 송신자) 수신 시 부족한 꼬리는 `privacy=false`·`mode=Desktop`·append `None`으로 해석한다. 거부 verdict에 `selected_session_version`이나 capability가 실려 오면 둘 다 무시하고 광고·선택값으로 쓰지 않으며 거부 종료를 유지한다.
- 스칼라 version의 의미는 "내가 말할 수 있는 최소 세대"다. 범위 [2,3]이면 스칼라는 2다. 구 상대는 스칼라 불일치로 명시 거부하고, 신 상대는 범위로 협상한다. verdict 스칼라는 호스트의 최소 세대, `selected_session_version`이 세션의 진실이다. 둘이 모순되면 컨트롤러는 세션을 거부한다.
- 세대 조합 표: 구(스칼라 1, 범위 없음)↔신(범위 [2,2]): 구 호스트는 `Incompatible` 명시 거부, 신 호스트는 구 intro의 스칼라 1을 보고 `Incompatible` 거부. 신[2,3]↔신[2,2]: 교집합 2로 성립, `selected=2`. 신[2,3] 컨트롤러↔범위 없는 SESSION 2 호스트: 호스트가 append를 무시하고 `selected` 없는 verdict를 보내면 컨트롤러는 `selected` 부재를 스칼라 값(2)과 동일시해 성립시킨다. 반대 방향도 같다. 교집합 없음·floor 초과: verdict `Refusal::Incompatible`을 싣고 capability 광고는 싣지 않는다. 무효 범위(`min > max`, 스칼라가 범위 밖)는 세션을 `Incompatible`로 거부한다. 호스트 수용 규칙: intro scalar가 내 범위 밖이어도 범위 교집합이 있으면 수용하고 교집합 최고값을 selected로 보낸다. 교집합이 없으면 `Incompatible` 거부다. 컨트롤러 [3,4]↔호스트 [2,3]은 `selected=3`으로 성립하며, verdict scalar(호스트 최소 세대 2)와 selected가 다른 것은 모순이 아니다. 모순은 selected가 양쪽 범위 밖이거나 scalar보다 작을 때뿐이며 이때 컨트롤러는 거부한다. 컨트롤러 floor 초과 시 컨트롤러가 세션을 종료하고 사유는 로컬 감사에만 남긴다. 호스트 floor가 교집합 최고값보다 높으면 호스트는 `Incompatible` 거부 verdict를 보내며 페어링은 저장하지 않는다. `selected` 부재 동일시는 verdict scalar 기준이다. 거부 verdict에는 `selected`와 capability를 싣지 않고 scalar는 호스트 최소 세대를 싣는다. `session_range`만 있고 capability가 없으면 모듈 광고 없음으로, 반대면 범위 없음(스칼라 세대만)으로 취급한다.
- 버전 선택 규칙: 호스트가 양쪽 범위의 교집합 중 가장 높은 버전을 선택하고, 선택 결과를 verdict의 append 필드 `selected_session_version`에 싣는다. 컨트롤러의 기존 exact-match 검사는 "선택 결과가 내 범위 안인가" 검사로 교체한다. 보안 최소 버전(`session_floor`)은 로컬 정책이 소유하며, floor 미만으로는 협상하지 않는다. 이 범위 필드가 있어야 SESSION 3 도입 시 SESSION 2 상대와 코어 세션 + 공통 모듈로 성립한다는 하위 1개 메이저 호환 약속이 표현 가능하다.
- 매트릭스 확장 축: `SIGNAL_VERSION`×릴레이 세대가 다르면 릴레이 단계에서 명시 거부한다. 직접연결은 릴레이 축이 빠질 뿐 SESSION 매트릭스를 그대로 따른다. 웹 콘솔·모바일도 같은 SESSION 매트릭스를 따르며, 웹은 서버 측 컨트롤러 버전으로 판정한다.
- 매트릭스의 각 셀은 계약 테스트 1개 이상으로 고정한다.

### 광고

- 컨트롤러는 `ControllerIntro`, 호스트는 `HostVerdict`의 선택 필드로 capability를 광고한다. `HostHello`는 표시용 갱신에만 쓴다.
- 광고의 의미는 지원 상태다. 정책 강제 비활성화와 사용자 토글 꺼짐을 구분하지 않고 비트 0으로 알리며 상품 판정(`ui.branding`)은 광고하지 않는다. 초기 광고에서도 정책으로 꺼진 모듈은 비트 0이다. 역할별 액션은 부록 I 비트 위치를 쓰는 u16 비트셋이며 빈 자리는 0이다(목록·빈 문자열 표현 없음). 포함 여부는 아래 겹침 셀 판정표가 원본이며, 플랫폼 미지원이 disabled보다 우선한다. 선언하지 않은 역할은 미지원으로 취급하되, 양쪽 역할 모두 미지원이거나 단일 선언 역할이 미지원이면 활성이어도 제외한다. tombstone과 비광고 모듈의 `advertised_actions`는 빈 목록이다. 예산으로 생략된 모듈은 항목 자체가 없으며 수신 측은 부재를 `peer_unsupported`로 판정한다(비트 0 포함으로 표현하지 않는다).

  | 셀 (컴파일 포함 전제) | 광고 포함 | roles 비트 | 액션 비트 |
  |---|---|---|---|
  | 광고자 역할 플랫폼 지원, 활성 | 포함 | 광고자 역할만 | 광고자 역할 수용 액션 비트, 반대 역할 0 |
  | 광고자 역할 플랫폼 지원, disabled(토글·정책) | 포함 | 광고자 역할만 | 전부 0 |
  | 광고자 역할만 플랫폼 지원(반대 역할 미지원), 활성 | 포함 | 광고자 역할만 | 광고자 역할 수용 비트, 반대 역할 0 |
  | 광고자 역할만 플랫폼 지원(반대 역할 미지원), disabled | 포함 | 광고자 역할만 | 전부 0 |
  | 광고자 역할 플랫폼 미지원, 활성 | 제외 | — | — |
  | 광고자 역할 플랫폼 미지원, disabled | 제외 | — | — |
  | 단일 선언 역할 미지원, 활성·disabled | 제외 | — | — |
  | 컴파일 제거(not_included) | 제외 | — | — |

  제외는 항목 자체를 싣지 않는다는 뜻이다. `roles=0` 항목을 보내지 않으며, 수신 측은 부록 F대로 그런 항목을 무시한다.
- 광고자 역할 필터: 광고자는 이번 세션에서 자기가 맡는 역할 하나만 광고한다. 호스트(`HostVerdict`·호스트 `CapabilityUpdate`)는 host 역할을 선언한 모듈만, 컨트롤러(`ControllerIntro`·컨트롤러 `CapabilityUpdate`)는 controller 역할을 선언한 모듈만 싣는다. 따라서 `terminal` 같은 host 전용 모듈은 호스트만, `ops.wall` 같은 controller 전용 모듈은 컨트롤러만 광고하고 상대는 항목 자체를 싣지 않는다. `roles` 비트는 광고자 역할 비트 하나만 세우고 반대 역할 비트는 0, 반대 역할 액션 비트셋도 0으로 둔다. 겹침 셀 판정표의 플랫폼 지원·disabled 판정은 광고자 역할 기준으로 적용하며, 광고자 역할이 플랫폼 미지원이면 반대 역할이 지원이어도 제외한다. 수신 측은 광고자 역할과 다른 역할 비트가 서 있거나 반대 역할 비트셋이 0이 아닌 항목을 무시한다(자기 지원으로 오인 금지).
- 광고 항목은 `extension_id`, wire 버전 범위, 역할, 액션 비트셋이다. 문자열 모듈 ID는 wire에 싣지 않는다. 액션 비트 위치는 부록 I 표를 따르고, 모르는 액션 비트는 무시한다. 비정규 CBOR 인코딩이면 광고 전체를 거부하고, 무효 항목은 부록 F대로 항목만 무시한다.
- canonicalization: 항목은 `extension_id` 오름차순, 중복 `extension_id`나 충돌하는 버전 범위가 있으면 광고 전체를 거부하고 모듈 전체를 `peer_unsupported`로 취급한다. 조용한 절단은 금지한다.
- 바이트 예산: capability 광고는 최대 4KiB, 모듈 최대 64개, 모듈당 액션 최대 16개다. intro·verdict를 실은 핸드셰이크 메시지 전체는 코드 `MAX_MSG` 16KiB를 넘을 수 없으며, 광고 4KiB는 그 안에 포함된다(control 레인 64KiB와 별개다). 수신 측에서 예산 초과 광고는 전체 거부한다. 송신 측이 예산을 넘으면 PRD-1 매니페스트 절의 우선순위가 낮은 모듈부터 항목을 생략한다. 생략된 모듈은 부재이며 수신 측은 `peer_unsupported`로 판정한다. 부재의 의미는 "지원 미확인 = 미지원으로 취급"으로 고정하고, disabled(비트 0으로 포함)와 구분한다.
- 세션 중 갱신: 런타임 토글로 지원 상태가 바뀌면 capability 갱신 메시지를 보낸다. 갱신 메시지는 control 레인 전용 variant이며 전체 목록과 capability_generation(u32, 단조 증가)를 싣는다. 모듈 Open은 갱신과 같은 control 레인으로 보내 순서가 보장되게 한다(bulk 데이터만 bulk 레인). 세대가 낮은 갱신은 폐기한다. 끄는 경우 snapshot 예외(PRD-1 판정 절)에 따라 진행 중 하위 세션을 종료하고, 켜는 경우 다음 모듈 요청부터 적용한다.
- 갱신 의미론 정합: 갱신이 알리는 것은 지원 상태의 변화뿐이다. 사용자가 끈 경우와 정책으로 강제 비활성화된 경우를 구분하지 않고 "지원 중단"으로만 알린다. 상대 UI 사유는 `peer_unsupported`로 표시하며, 정책 누설을 만들지 않는다.
- 인증 수준: intro capability는 Noise payload로 인증되고, verdict capability는 파생 키 AEAD로 인증된다. 둘 다 상대의 진실성을 보장하지 않는다. `First` 패턴에서는 safety code 확인이 UI 단계로 고정되며, 확인 전에는 capability를 판정 근거로 쓰지 않고 컨트롤러가 클립보드 등 모듈 데이터를 보내지 않는다. 거짓 광고 호스트가 모듈 데이터를 끌어내는 경로를 막는 것은 호스트 재판정이 아니라 컨트롤러 측 전송 게이트다. 호스트 자원 판정은 호스트 재판정이 최종이다.
- 광고는 E2E 구간 안에서만 오간다. 릴레이 메타데이터 누수는 P5에 명시한 범위를 인정한다.

### 단독 모듈 세션 협상

컨트롤러는 호스트 capability를 모른 채 `SessionMode`를 골라야 한다. 단독 모듈 세션(terminal 등)은 blind 요청으로 정의하고, 거부 의미론을 고정한다. `ModuleStandalone`은 데스크톱 세션 없이 envelope 모듈 하나를 여는 단독 모드다(선언 모듈은 `files.manager`·`net.port-forward`이며 매니페스트 `session_modes` 원본은 PRD-1 7장 잔여 필드 표). 모듈 특정은 Confirm 뒤 envelope Open으로 하며, coarse/상세 경계와 페어링 저장 표는 terminal 단독 세션과 같다. 신규 wire 모드 도입은 2026-12-23 승인됐다.

SessionMode·Refusal wire 값 (동결, 원본). 기존 값은 현 코드(`crates/rete-proto/src/handshake.rs`, rete@f7d4a90) 인코딩 그대로이며 신규 값은 append만 한다.

| SessionMode | wire 값 | Refusal (coarse) | 값 |
|---|---|---|---|
| Desktop | `false` | Incompatible | 0 |
| Terminal | `true` | PairingRequired | 1 |
| Application | u8 2 | TerminalUnavailable | 2 |
| ViewOnly | u8 3 | ApplicationUnavailable | 3 |
| Extension | `[4, w, h]` | ExtensionUnavailable | 4 |
| DeviceAction | `[5, action]` | ModuleStandaloneUnavailable | 5 (신규 append) |
| ModuleStandalone | u8 6 (신규 append) | | |

- Refusal은 open enum이라 구 디코더는 값 5를 Unknown(5)으로 수신한다. SESSION 2 디코더는 mode raw 값을 먼저 판독해 버전 교집합이 없으면 미지 mode도 malformed가 아닌 Incompatible로 거부한다. SESSION 1 호스트는 mode=6을 디코딩하지 못하면 평문 `HandshakeReply{error: Malformed}`를 보내고 종료한다(verdict는 보내지 않는다, secure.rs:910-913의 fail()). 현 컨트롤러는 Malformed를 일반 실패로 표시한다(secure.rs의 handshake_problem). 신 컨트롤러가 이를 Incompatible(업그레이드 안내)로 표시하는 동작은 M0-14가 구현한다. 이미 배포된 구 컨트롤러의 표시는 바꿀 수 없다. 이 경로는 호스트 명시 거부가 아니므로 G3 예외로 두고 도입 확인에 포함한다. 구 디코더의 mode=6·Refusal 5 처리 golden-bytes 실측은 M0 게이트 항목이다.
- ModuleStandalone coarse 판정 기준(동결): 선언 모듈 중 하나라도 컴파일 포함·플랫폼 지원이면 coarse 수락하고, 전부 불가일 때만 `ModuleStandaloneUnavailable`로 coarse 거부한다. 정책·상품 판정·런타임 토글 꺼짐은 coarse 판정에 넣지 않고 상세 단계에서 판정한다. 한쪽만 컴파일 제거된 경우 coarse 수락 뒤 Confirm 후 Open에서 `peer_unsupported`로 상세 거부한다. M1 agent 시드에는 선언 모듈이 없어 agent 프로필은 coarse 거부한다.
- blind 협상(동결): 컨트롤러는 intro에 자기 capability를 광고하고, 호스트는 Confirm 직후·승인 Pending 생성 전에 `CapabilityUpdate`로 광고한다. 광고 세대는 초기 광고 0 규칙을 그대로 써서 이 광고가 세대 0이며 첫 갱신은 1이다. 컨트롤러는 호스트 광고 수신 전에는 envelope Open을 보내지 않고, Confirm 후 10초 안에 광고가 오지 않으면 `peer_unsupported`로 종료한다. 광고 수신 후 선언 모듈 Open 1건만 중간 상태에서 허용한다.

- 단독 모드 순서 다이어그램을 고정한다.

```text
ControllerIntro(mode=Terminal | ModuleStandalone)
  → HostVerdict: coarse 수락/거부만 (상세 사유·capability 없음)
  → [거부] 세션 종료. 페어링 저장은 거부 종류별 표를 따름. UI는 coarse 사유와 다음 행동만 표시
  → [수락] Confirm
  → 상세 판정 + 승인(Pending 가능)   // "세션은 맺되 모듈은 아직 안 연" 중간 상태
  → [Deny] 상세 사유와 함께 종료. 페어링은 저장됨 (모듈만 거부)
  → [Allow] 셸 시작 (Terminal) / 선언 모듈 envelope Open (ModuleStandalone, 호스트 광고 수신 후)
```

- 자동 fallback(데스크톱으로 전환)은 하지 않는다. 미페어링 상대에게는 상세 사유를 줄 채널이 없으므로 coarse 거부까지만 전달한다. `approval_required`는 verdict가 아니라 Confirm 이후 `Pending`으로 표현한다.
- 중간 상태 규칙: 타임아웃은 60초이며 기산점과 종료 처리는 envelope 절의 Pending 기산 규칙이 원본이다. 초과 시 상세 사유 `approval_denied`로 종료한다. 호스트당 동시 중간 상태 상한은 4개다. 중간 상태에서는 files 태스크, direct 연결, 카메라 수신, bulk 레인 모듈 트래픽을 개시하지 않는다. 예외는 ModuleStandalone에서 호스트 광고 수신 후 보내는 선언 모듈 envelope Open 1건뿐이며, 그 Open이 승인 Pending을 만든다. 컨트롤러는 그 외 모듈 요청을 Allow를 받기 전에 보내지 않으며, 먼저 도착한 요청은 호스트가 폐기한다.
- coarse/상세 경계 전수 열거: coarse 거부는 버전 불일치, 페어링 필요, 단독 모드 자체 미지원(컴파일 제거·플랫폼)뿐이다. 정책·상품 판정·승인 판정은 전부 상세 단계에서 수행한다. 따라서 같은 정책 deny가 구현 순서에 따라 페어링 저장 결과를 바꾸지 않는다. 페어링 저장은 거부 종류별 표를 따른다. 버전 불일치: 저장 안 함. 페어링 필요(신원 미확인): 저장 안 함. 단독 모드 미지원(컴파일 제거·플랫폼), application·extension unavailable, view-only 잠금 강등: 저장함. DeviceAction 페어링 패턴 거부, 페어링 코드 오류·취소, rate limit 거부: 저장 안 함. 정책·상품 판정·승인 상세 Deny: 저장함(Confirm 이후 상세 판정 시점에 저장). Confirm 미도착으로 종료된 세션: coarse 수락 시점에 이미 저장된 경우 유지, 아니면 저장 안 함. 즉 신원이 확인된 상대는 모듈 구성·정책과 무관하게 저장되며, 컴파일 제거와 정책 deny가 저장 여부로 구분되는 오라클이 없다. 이는 현 코드 동작(버전·admission 거부 시 미저장, terminal 불가 시 저장)과 일치한다. 단독 모드 미지원, application·extension unavailable, view-only 강등의 저장은 Confirm 전 verdict 단계에서 수행하는 P7 예외이며, 근거는 신원 확인이 끝난 상대의 키 저장이라 재생으로 새 신원을 만들 수 없다는 점이다. 상세 Deny 저장은 Confirm 이후 상세 판정 시점이다. 신규 페어링은 현 코드 동작대로 코드=동의를 동결한다. 별도 호스트 승인 절차는 도입하지 않는다. 무인 호스트도 코드로 페어링할 수 있다. 중간 상태 상한은 호스트 전체 4개, 상대별 2개다.
- 사전 capability 조회 채널은 만들지 않는다. 미인증 상대에게 모듈 인벤토리를 주는 경로를 늘리지 않기 위해서다.

### 거부 사유 정보량

- 미페어링/미확인 상대에게는 coarse refusal(기존 `Refusal` 수준: incompatible, pairing required, unavailable)만 준다. `policy_denied`와 `entitlement_required`를 구분해 알려주지 않는다.
- 상세 사유 코드는 Confirm 이후에만 전달한다. 정보량 기준은 페어링 여부로 단순화한다: 페어링된 상대에게는 상세 사유를 전달하고, 미페어링 상대에게는 coarse 종료만 한다. 상품 사유(6·7) 노출은 페어링 상대에 한해 수용한다. 거부 채널 범위: envelope 모듈 거부는 헤더 `refuse_reason`으로, 단독 세션·기존 variant 거부는 방향에 맞는 `ModuleRefusal`(양방향 variant)로 싣는다. 컨트롤러가 호스트 개시 기존 variant 요청을 거부할 때도 ControllerMsg `ModuleRefusal`을 쓰며 envelope Refuse로 대신하지 않는다. 정보량 제한 상대에게는 envelope 헤더 사유를 `temporarily_unavailable`로 뭉개고 `ModuleRefusal`은 보내지 않는다. 페어링 판정 시점은 Confirm 완료 시점이며, 신규 페어링 첫 세션도 Confirm 뒤에는 페어링된 상대다. `ModuleRefusal` payload는 `[extension_id: u16, subsession_id: u32, terminal_id: u32, reason: u8]`이며 단독·기존 variant 세션은 subsession_id=0이다. terminal_id는 컨트롤러가 할당하는 0이 아닌 값으로 세션 내 동시 terminal 요청 사이에서 유일해야 하며, terminal이 아닌 요청은 0이다. 동시 terminal 거부는 terminal_id로 특정한다. coarse refusal의 순서 자체가 버전·페어링 상태 오라클이 되지 않도록 거부 응답의 종류와 타이밍을 균일화한다.
- 거부 시 verdict에 capability 광고를 싣지 않는다.
- 신원 페어링, 세션 입장, 모듈 허용은 세 단계로 분리한다. 페어링 저장은 8장의 거부 종류별 표를 따른다. 신원이 확인된 상대는 정책 거부와 무관하게 저장한다.

### 모듈 하위 세션과 envelope (G6)

- 기존 모듈은 기존 variant를 유지한다. 신규 모듈만 envelope를 쓴다. 이중 체계를 인정하고, 기존 variant의 envelope 이관은 별도 결정으로 미룬다.
- envelope variant 배정: 부록 D 번호표대로 `ModuleControl`·`ModuleBulk`를 HostMsg와 ControllerMsg 양쪽에 append하고, `lane()`은 variant로 레인을 결정한다. capability 갱신은 `CapabilityUpdate` variant다. 승인 통지는 승인 판정 쪽이 요청 쪽으로 보내는 `ApprovalNotice`(HostMsg는 호스트→컨트롤러, ControllerMsg는 컨트롤러→호스트), 승인 취소는 요청 쪽이 판정 쪽으로 보내는 `ApprovalCancel`(양방향 variant)이다. `ApprovalNotice` payload는 `[request_id bstr 16, extension_id u16, subsession_id u32, approval_generation u16, terminal_id u32, state: u8(0=대기,1=승인,2=거부,3=만료)]`이며 양방향 같은 형식·state 의미다. `ApprovalCancel` payload는 `[request_id bstr 16, extension_id u16]`이며 request_id가 16바이트 전부 0이면 해당 extension_id의 Pending 전부를 취소한다(건수는 그 시점 Pending 전부로 고정). terminal_id는 컨트롤러 할당·0 금지·동시 terminal 간 유일이며 비터미널 센티넬은 0이다. approval_generation은 notice 자체 세대(초기값 1, 상태 변경마다 +1, 0 무효)이며 capability 세대·envelope generation과 별개 이름공간이다. stale 판정 범위는 request_id 단위다: 같은 request_id에서 마지막으로 본 값보다 작거나 같은 notice는 stale로 폐기하고, 다른 request_id의 값과는 비교하지 않는다(새 요청의 초기값 1은 이전 요청의 큰 값과 무관하게 유효하다). 종료 상태(state=1·2·3) 확정 뒤 같은 request_id의 notice는 세대를 불문하고 폐기한다. Pending 만료는 60초로 통일한다. 기산점은 단독 세션(terminal·ModuleStandalone)이 중간 상태에 들어간 시각이고, 데스크톱 하위 세션(envelope·기존 variant)은 판정 쪽이 Pending을 만든 시각이며, 만료 시 판정 쪽은 state=3 notice를 보내고 envelope는 Refuse(`approval_denied`), 기존 variant·단독은 `ModuleRefusal`(`approval_denied`) 또는 상세 거부로 종료한다. notice 수신 전 request_id를 모르는 취소는 해당 extension_id의 그 시점 Pending 전부를 취소하는 것이 의도이며, 판정 쪽은 취소된 request_id들을 세션 내 폐기 목록에 넣어 뒤늦게 도착·교차한 state=0 notice를 요청 쪽이 폐기하게 한다(새 요청은 새 request_id를 받으므로 영향 없음). 65535 다음 상태 변경은 그 request_id를 세션 내 재사용 금지로 폐기하고 새 request_id로 다시 통지한다. request_id는 승인 요청을 받는 쪽이 세션 범위에서 유일하게 할당한다. 취소와 승인 확정이 경합하면 판정 쪽이 먼저 처리한 쪽이 이긴다: 취소가 먼저면 Pending을 제거하고 state=2 notice를 보내며, 승인이 먼저면 취소를 무시하고 요청 쪽은 원치 않으면 Close로 종료한다. 취소로 인한 거부의 사유 코드는 `approval_denied`다. Pending 진입 채널은 ApprovalNotice다. 모듈 요청 자체가 승인 요청을 겸하며, 자기 승인 구조를 만들지 않는다.
- 레인 간 순서: bulk Data는 Accept 수신 뒤에만 보낸다. Accept 전 도착 Data는 부록 G 보류 버퍼 규칙을 따르고, 미지 subsession Data는 폐기한다. capability 세대(capability_generation, u32)는 초기 광고 0, 첫 갱신 1이며 재연결 시 초기화된다. 2^32-1에 도달하면 그 세션에서는 더 갱신하지 않고 재핸드셰이크로 새 세션을 맺는다(wrap 재사용 금지). 구버전 상대에게는 envelope를 보내지 않는다(capability 광고가 없으면 모듈 자체가 `peer_unsupported`).
- envelope 헤더는 코어가 강제한다: `{ extension_id, kind: Open|Accept|Refuse|Data|Close, wire_version, subsession_id, envelope_generation, negotiated: Option<[selected_wire: u16, read_only: bool, expires_in_secs: Option<u32>, subsession_limit: u8]>, refuse_reason: Option<ReasonCode>, payload: Option<bytes> }`. payload만 opaque다. 헤더 CBOR 인코딩은 배열 구조체로 필드 번호를 고정한다: 0=extension_id(u16), 1=kind(u8, closed enum: 0=Open,1=Accept,2=Refuse,3=Data,4=Close. 모르는 kind는 폐기하고 Refuse를 회신하지 않는다), 2=wire_version(u16), 3=subsession_id(u32), 4=envelope_generation(u16), 5=negotiated(Option), 6=refuse_reason(Option<u8> 사유 코드값), 7=payload(Option<bytes>, null 인코딩). Accept의 협상 결과와 Refuse 사유는 헤더에 실어 코어가 상태기계와 큐 격리를 보장한다. wire용 constraints는 negotiated 배열에 평탄화해 싣는 축소 스키마이며 인코딩 원본은 부록 G다. 상품 판정의 절대 만료 시각은 판정 내부 정보라 wire에 싣지 않는다. 모듈별 payload 디코딩 실패는 세션 오류가 아니라 해당 하위 세션 거부로 처리한다.
- `subsession_id` 이름공간: opener가 할당하며 컨트롤러 개시는 홀수, 호스트 개시는 짝수를 쓴다. 동시 open 충돌은 id가 다르면 별도 하위 세션으로 취급하고 `max_subsessions`로 제한한다. `envelope_generation`(헤더 필드 `generation`, u16)은 1..65535만 유효하고 0은 무효다. 같은 subsession_id 재사용 시 opener가 +1 하며, 65535 다음 재사용이 필요하면 그 id를 세션 내 영구 폐기하고 새 id를 할당한다(새 id의 generation은 1). 폐기된 id·세대의 늦은 패킷은 id가 재사용되지 않으므로 구분되어 폐기된다. half-close는 Close 이후 반대 방향 Data를 폐기하는 것으로 처리한다. open timeout 후 늦은 Accept는 generation 불일치로 폐기한다.
- 프레임 상한은 아래 표 하나로 동결한다. 상한은 암호화 오버헤드를 포함한 wire 프레임 전체 크기이며 payload만의 크기가 아니다. 송신 측은 인코딩된 envelope 헤더·payload·암호화 오버헤드 합이 상한 이하임을 보장해야 하고, `max_frame_bytes`는 그 합에 대한 매니페스트 선언이다.

  | 대상 | 상한 (wire 전체) | 비고 |
  |---|---|---|
  | 핸드셰이크 메시지(intro·verdict 포함) | 16KiB (`MAX_MSG`) | capability 광고 4KiB 포함 |
  | control 레인 프레임 | 64KiB (`MAX_CONTROL_MSG`) | Open 포함, payload 단독 상한 아님 |
  | bulk 레인 프레임 | 2MiB (`MAX_BULK_MSG`) | Data 포함, payload 단독 상한 아님 |

  실제 적용 상한은 레인 상한과 매니페스트 `max_frame_bytes` 중 작은 값이며, 선언이 레인 상한을 넘으면 매니페스트 검증에서 거부한다. lanes=[]인 기존 variant 모듈의 0 센티넬(max_frame_bytes=0·queue_bytes=0·max_subsessions=0)은 envelope 수치 미적용 표시이며 이 상한·큐 규칙의 적용 대상이 아니다. envelope 모듈(lanes 비어 있지 않음)은 세 수치가 모두 양수여야 하며 0이면 매니페스트 검증 실패다.
- 큐 격리 구체화: control/bulk 단일 FIFO의 head-of-line blocking을 막기 위해 안전 메시지(Bye, `ModuleRefusal`, 강등, 긴급 중지)는 우선순위 슬롯으로 모듈 트래픽을 선점한다. 순서 규칙: 안전 메시지는 아직 송신이 시작되지 않은 큐 대기 모듈 프레임보다 앞에 들어가되, 이미 송신 중(부분 기록 포함)인 프레임은 중단하지 않는다. 안전 메시지끼리는 FIFO다. 기아 방지: 모듈 큐가 비어 있지 않으면 안전 프레임을 연속 4개까지만 먼저 보내고 다음에는 모듈 프레임 1개를 보장한다. 모듈 큐 상한은 모듈별 `queue_bytes`(레인 합산, 제어 프레임 포함 계수)이며 full 시 `drop_policy`별 동작은 다음과 같다. Bulk 레인이 없는 control 전용 모듈(`ops.wall`·`ops.power`)은 Data 경로가 없어 drop_policy=Never로 동결하고(DropOldest·CoalesceLatest 선언 금지), 큐 full 시 새 open 거부와 Active 프레임 상한 초과 시 Close 규칙을 그대로 적용한다. Close 자체는 우선순위 슬롯으로 보내 큐 full에 막히지 않는다. `Never`: 기존 큐 데이터를 버리지 않고 새 하위 세션 open을 `temporarily_unavailable`로 거부하며, Active Data가 상한을 넘으면 Close로 하위 세션을 실패 확정한다. `CoalesceLatest`: 매니페스트가 선언한 합침 키가 같은 대기 프레임만 최신 값으로 교체하고, 합칠 대상이 없으면 새 프레임을 버린다. `DropOldest`: 같은 모듈의 가장 오래된 대기 Data 프레임부터 버려 자리를 만들고, 버릴 Data가 없으면 새 프레임을 버린다. Open·Accept·Refuse·Close 같은 제어 프레임은 drop_policy 폐기 대상이 아니다.
- 큐 레인 간 순서·공정성 (동결): 모듈 큐는 모듈별·레인별 FIFO이며 같은 레인 안에서 순서를 바꾸지 않는다. 전송 선택 우선순위는 우선순위 슬롯(안전 메시지·Close) → control 레인 모듈 프레임 → bulk 레인 모듈 프레임 순이다. 같은 우선순위(같은 레인)에서는 대기 프레임이 있는 모듈을 `extension_id` 오름차순 라운드로빈 커서로 한 프레임씩 순환하며, 다른 모듈에 같은 레인 대기 프레임이 있으면 한 모듈이 연속 2프레임을 보내지 않는다(우선순위 슬롯 제외). bulk 기아 방지 예외: 대기 모듈 프레임이 있는 모듈이 한 모듈뿐이고(다른 모듈 대기 없음) 그 모듈의 control 큐와 bulk 큐가 모두 비어 있지 않을 때만, 통상 control 우선을 예외로 그 모듈의 control 레인 프레임을 연속 4개까지 보낸 뒤 다음 모듈 프레임은 bulk 레인 1개로 보장한다(그 모듈에 bulk만 남으면 바로 bulk 1개). 다른 모듈이 어느 레인이든 대기 중이면 이 예외를 쓰지 않고 라운드로빈을 지키며, 다른 모듈의 대기가 소진된 뒤에만 위 단일 모듈 예외 또는 다음 선택에서 bulk를 보낸다. 안전 프레임 연속 4개 제한 뒤의 모듈 프레임 1개 보장은 이 라운드로빈·레인 공정성 선택을 그대로 쓴다(별도 큐를 만들지 않는다). `drop_policy`로 버려지는 것은 bulk Data 대기 프레임뿐이며 control 레인·우선순위 슬롯 프레임은 버리지 않는다. 연결(피어)별 큐는 독립이며 한 피어의 queue full·백프레셔가 다른 피어의 프레임 송신 순서를 막지 않는다. 공정성 계수·커서는 wire 필드로 싣지 않으므로 wire 변경이 없다. M0-15 테스트 케이스: ① 단일 모듈만 control·bulk 대기 시(bulk 기아 방지 예외) bulk가 5번째 모듈 프레임 안에 나감, ② 두 모듈 control 대기 시 프레임이 라운드로빈으로 교대하고 4연속 예외가 적용되지 않음, ③ 안전 4연속 뒤 모듈 프레임 1개, ④ 한 피어 queue full이 다른 피어 송신을 막지 않음, ⑤ control 레인·Close가 drop_policy 폐기 대상이 아님.
- 파일럿 2종은 기존 variant라 envelope를 타지 않는다. M0/M1 게이트에 합성 테스트 모듈 3종(extension_id 60000=Never, 60001=DropOldest, 60002=CoalesceLatest)으로 envelope 전 경로(Open/Accept/Refuse/Data/Close, timeout, 큐 격리)를 관통하는 테스트를 포함한다. 합성 모듈은 부록 C·G 표 값 그대로 선언해 drop_policy 3종 테스트가 표와 어긋나지 않게 하며, 61종 표·advertised_actions에는 넣지 않는 테스트 전용 예외다(매니페스트 검증은 테스트 빌드에서 합성 모듈 3종을 범주 밖으로 실패시키지 않는다). 합성 테스트 모듈은 테스트 빌드에만 포함하고 출하 빌드에는 넣지 않는다. 큐 격리 합격 기준: 모듈 큐가 full인 상태에서 넣은 안전 프레임이 송신 중 프레임을 제외한 대기 모듈 프레임보다 먼저 나가고, 안전 프레임 연속 송신 중에도 모듈 프레임 1개가 5번째 안에 나가며, drop_policy 3종이 위 표대로 동작함을 테스트로 고정한다. 게이트는 테스트 빌드 산출물로 검증한다. 첫 실전 검증을 M5까지 미루지 않는다.
- envelope는 control/bulk 레인 전용이다. file 레인은 기존 file-fetch 전용으로 유지하고 모듈 선언 대상에서 제외한다. 데이터그램은 코어 미디어와 기존 오디오 경로 전용으로 유지한다. 새 레인이 필요하면 signaling/session 버전 이벤트로 취급한다.
- 하위 세션 상태기계: `Open → Pending → Accept/Refuse/Close → Active → Close`. Pending 진입은 승인 필요 판정, 승인 시 Accept, 거부·만료 시 Refuse, Pending 중 Close 수신 시 종료한다. Active에서 Refuse 수신 시 Close를 송신하고 종료한다. 중복 open 거부 사유는 `temporarily_unavailable`이며 호스트 opener 짝수 할당에서 0을 제외한다. 전이 목록 원본은 부록 G 전이표이며 이 문자열은 그 요약이다. `subsession_id`와 `envelope_generation`으로 늦은 데이터를 폐기한다. open timeout은 10초이며, 시간초과 시 `peer_unsupported`로 취급하고 재시도하지 않는다. Pending 중에는 open timeout을 정지하고 Pending 확정 후 10초를 다시 센다. 단독·기존 variant 요청의 subsession_id는 0이다. 중복 open은 기존 하위 세션을 유지하고 새 요청을 거부한다. 코어 세션 종료 시 모든 하위 세션을 정리한다.
- 큐 격리: 모듈별 `max_frame_bytes`, `queue_bytes`, `drop_policy`, `max_subsessions`를 매니페스트가 선언하고 전송 계층이 강제한다. 안전 메시지(강등, 긴급 중지, Bye, `ModuleRefusal`)는 위 큐 격리 구체화 절의 우선순위·기아 방지 규칙을 따르는 보장 경로를 쓴다.
- 버전 협상: 양쪽 wire 범위 교집합 중 가장 높은 버전을 고른다. `wire_security_floor` 미만으로는 협상하지 않고 `peer_unsupported`로 거부한다.
- host 전용 모듈의 negotiated 하한 전달 (동결, **wire 변경 없음**): host 전용 모듈(호스트만 capability 항목을 싣고 컨트롤러는 싣지 않는 모듈)에서 호스트는 `wire_security_floor`를 새 wire 필드로 싣지 않고, `HostVerdict`·호스트 `CapabilityUpdate` 광고 항목의 `wire_min`에 `max(manifest wire_min, wire_security_floor)`를 실어 하한을 전달한다(부록 F 6원소 항목 형식 그대로). `wire_security_floor > wire_max`인 모듈은 광고하지 않으며 요청을 `peer_unsupported`로 거부한다. 예: `wire_min=1, wire_max=3, wire_security_floor=2`인 모듈의 광고 `wire_min`은 2다. 호스트가 opener인 host 전용 모듈의 Open은 `wire_version`=호스트 광고 `wire_max`(opener 최대값)로 보내고, 컨트롤러(responder)는 광고된 `[adv_min, adv_max]`와 자기 로컬 `[wire_min, wire_max]`·`wire_security_floor`의 교집합 중 최고값을 `negotiated.selected_wire`로 골라 Accept 헤더 `wire_version`에 echo한다. 선택 가능한 값이 `max(adv_min, 로컬 wire_min, 로컬 wire_security_floor)` 미만이거나 컨트롤러가 모듈을 모르면 Refuse(`peer_unsupported`)로 거부한다. 호스트(opener)는 Accept의 `selected_wire`가 자기 광고 범위 밖이거나 `wire_security_floor` 미만이면 아래 malformed 처분표의 invalid Accept 규칙(폐기+Close(`temporarily_unavailable`))을 적용한다. 컨트롤러 전용 모듈은 같은 규칙을 역할만 뒤집어 컨트롤러 광고 `wire_min`에 하한을 싣는다. 비광고 tombstone host 전용 모듈은 종전대로 광고하지 않으며 요청 시 상세 거부한다. 부록 F 광고 항목(6원소)·부록 G envelope 헤더(8원소·`negotiated` 4원소)·부록 D variant 번호는 바꾸지 않으므로 E-04는 **wire 변경 없음**으로 판정하고 M0 게이트 전 결정으로 격상하지 않는다(M0-13 광고 golden·M0-15 envelope 합성 테스트가 이 규칙을 그대로 쓴다).
- malformed envelope 처분표 (동결): 헤더 배열 길이 5..=7이면 없는 뒤쪽 Option 필드(`negotiated`·`refuse_reason`·`payload`)는 null로 해석하고(정상 처리, malformed 아님), 0..=4는 필수 필드 부족 malformed로 폐기하며, 8 초과 꼬리 원소는 종전대로 건너뛴다. 아래 표의 각 행은 M0-15 테스트 케이스 1개와 1:1 대응한다(테스트 열이 그 이름이다). "사유 없음"은 Refuse·Close를 회신하지 않는 폐기이며 감사 기록도 남기지 않는다.

  | ID | malformed 조건 | 검출 지점 | 처분 | Close/Refuse 사유 | subsession 결과 | M0-15 테스트 |
  |---|---|---|---|---|---|---|
  | M-01 | 헤더 CBOR 디코딩 실패(잘림·타입 불일치·무효 definite-length) | 코어 헤더 디코더 | 프레임 폐기 | 사유 없음(Refuse/Close 미전송) | 변경 없음 | `malformed_header_decode_discard` |
  | M-02 | 모르는 `kind` 값(0..4 밖) | 코어 헤더 디코더 | 프레임 폐기 | 사유 없음(Refuse 회신 금지) | 변경 없음 | `unknown_kind_discard` |
  | M-03 | 헤더 배열 길이 0..=4(필수 필드 부족) | 코어 헤더 디코더 | 프레임 폐기 | 사유 없음 | 변경 없음 | `short_header_discard` |
  | M-04 | `envelope_generation=0` | 코어 헤더 검사 | 프레임 폐기 | 사유 없음 | 변경 없음 | `generation_zero_discard` |
  | M-05 | Open의 `envelope_generation != 1` | 코어 Open 검사 | Refuse 송신 | `temporarily_unavailable` | 생성 안 함(종료) | `open_generation_invalid_refuse` |
  | M-06 | Open `subsession_id` 패리티 위반 또는 0 | 코어 Open 검사 | Refuse 송신 | `temporarily_unavailable` | 생성 안 함 | `open_subsession_id_invalid_refuse` |
  | M-07 | Open `wire_version` != opener 광고 `wire_max` | 코어 Open 검사 | Refuse 송신 | `temporarily_unavailable` | 생성 안 함 | `open_wire_version_invalid_refuse` |
  | M-08 | Open `negotiated` 또는 `refuse_reason` non-null | 코어 Open 검사 | Refuse 송신 | `temporarily_unavailable` + 감사 | 생성 안 함 | `open_forbidden_field_refuse` |
  | M-09 | Open payload null·CBOR 맵 아님·canonical 위반(무효 definite/키 순서/중복 키/깊이>4) | 모듈 파라미터 검증 | Refuse 송신 | `temporarily_unavailable` + 감사 | 생성 안 함 | `open_payload_invalid_refuse` |
  | M-10 | Open payload 모듈별 디코딩 실패(canonical 맵은 통과, 파라미터 의미·타입 불일치) | 모듈 디코더 | Refuse 송신 | `temporarily_unavailable` + 감사 | 생성 안 함 | `open_payload_module_decode_refuse` |
  | M-11 | 모르는 `subsession_id`에 대한 비-Open 프레임 | 코어 subsession 조회 | 프레임 폐기 | 사유 없음 | 변경 없음 | `unknown_subsession_discard` |
  | M-12 | Data 프레임이 control 레인(`ModuleControl`) 도착 | 코어 레인 검사 | 프레임 폐기 | 사유 없음 | 변경 없음 | `data_on_control_lane_discard` |
  | M-13 | Open/Accept/Refuse/Close 프레임이 bulk 레인(`ModuleBulk`) 도착 | 코어 레인 검사 | 프레임 폐기 | 사유 없음 | 변경 없음 | `control_kind_on_bulk_lane_discard` |
  | M-14 | control 전용 모듈(예: `ops.wall`·`ops.power`)에 Data 도착 | 코어 모듈 lane 검사 | 프레임 폐기 | 사유 없음 | 변경 없음 | `data_on_control_only_module_discard` |
  | M-15 | Accept payload/refuse_reason non-null 또는 `negotiated` null | 코어 Accept 검사 | Accept 폐기 + opener Close 송신 | `temporarily_unavailable` | 종료 | `accept_kind_field_invalid_close` |
  | M-16 | Accept 헤더 `wire_version` != `negotiated.selected_wire` | 코어 Accept 검사 | Accept 폐기 + opener Close 송신 | `temporarily_unavailable` | 종료 | `accept_wire_echo_mismatch_close` |
  | M-17 | Accept `selected_wire`가 opener 광고 범위 밖 또는 `wire_security_floor` 미만 | 코어 Accept 검사 | Accept 폐기 + opener Close 송신 | `temporarily_unavailable` | 종료 | `accept_selected_out_of_range_close` |
  | M-18 | Accept `expires_in_secs=0` 또는 `subsession_limit=0` | 코어 Accept 검사 | Accept 폐기 + opener Close 송신 | `temporarily_unavailable` | 종료 | `accept_zero_limit_close` |
  | M-19 | Refuse `refuse_reason` 누락·null 또는 payload/negotiated non-null | 코어 Refuse 검사 | 프레임 폐기 | 사유 없음 | 변경 없음(open timeout·유효 Refuse까지 유지) | `refuse_kind_field_invalid_discard` |
  | M-20 | Refuse `refuse_reason` 값이 1..14 밖 | 코어 Refuse 검사 | Refuse를 `temporarily_unavailable`로 정규화해 처리 | `temporarily_unavailable`(값 14) | 종료 | `refuse_unknown_reason_normalize` |
  | M-21 | 선택 전 Refuse `wire_version`이 opener 광고 `wire_max` echo 아님 | 코어 Refuse 검사 | 프레임 폐기 | 사유 없음 | 변경 없음 | `refuse_wire_version_mismatch_discard` |
  | M-22 | Data/Close의 `negotiated` 또는 `refuse_reason` non-null | 코어 Data/Close 검사 | 프레임 폐기 | 사유 없음 | 변경 없음(Close는 종료로 인정 안 함) | `data_close_forbidden_field_discard` |
  | M-23 | Close payload 비UTF-8·모르는 사유 문자열·최장 사유 코드 이름 길이 초과·후행 데이터 | 코어 Close payload 검사 | `temporarily_unavailable`로 취급하고 종료 | `temporarily_unavailable` | 종료 | `close_payload_fallback_close` |
  | M-24 | Active Data payload 모듈별 디코딩 실패 | 모듈 디코더 | Close 송신 | `temporarily_unavailable` + 감사 | 종료 | `data_payload_module_decode_close` |
  | M-25 | Data `envelope_generation` != subsession generation | 코어 Data 검사 | 프레임 폐기(보류하지 않음) | 사유 없음 | 변경 없음 | `data_generation_mismatch_discard` |
  | M-26 | Close/Refuse `envelope_generation` != subsession generation | 코어 Close/Refuse 검사 | 프레임 폐기 | 사유 없음 | 변경 없음(Close 종료로 인정 안 함) | `close_generation_mismatch_discard` |
  | M-27 | Active Data `wire_version` != `selected_wire` | 코어 Data 검사 | 프레임 폐기 | 사유 없음 | 변경 없음 | `data_wire_version_mismatch_discard` |
  | M-28 | Active Close `wire_version` != `selected_wire` | 코어 Close 검사 | 프레임 폐기 | 사유 없음 | 변경 없음(유효 Close·만료·timeout까지 유지) | `close_wire_version_mismatch_discard` |
  | M-29 | 보류 Data `wire_version`이 Accept `selected_wire`와 다름 | 코어 보류 버퍼 대조 | 해당 Data 폐기 | 사유 없음 | Accept는 유효, 불일치 Data만 폐기 | `held_data_selected_mismatch_discard` |
  | M-30 | 종료 뒤 도착한 Data·Accept | 코어 subsession 상태 검사 | 프레임 폐기(`envelope_generation` 대조 포함) | 사유 없음 | 종료 유지 | `post_close_data_accept_discard` |
  | M-31 | 기존 subsession에 중복 Open | 코어 Open 충돌 검사 | 새 요청에 Refuse 송신 | `temporarily_unavailable` | 기존 subsession 유지 | `duplicate_open_refuse` |
  | M-32 | `max_subsessions` 초과 Open | 코어 Open 상한 검사 | Refuse 송신 | `temporarily_unavailable` | 새 subsession 생성 안 함, 기존 유지 | `max_subsessions_open_refuse` |
  | M-33 | `queue_bytes` full + `drop_policy: Never` 새 Open | 전송 계층 큐 검사 | Refuse 송신 | `temporarily_unavailable` | 생성 안 함 | `queue_full_never_open_refuse` |
  | M-34 | `drop_policy: Never` Active Data 상한 초과 | 전송 계층 큐 검사 | Close 송신 | `temporarily_unavailable` | 종료 | `queue_full_never_active_close` |
  | M-35 | `drop_policy: CoalesceLatest` 합침 대상 없음 | 전송 계층 큐 검사 | 새 Data 폐기 | 사유 없음 | 변경 없음 | `queue_full_coalesce_no_target_discard` |
  | M-36 | `drop_policy: DropOldest` 버릴 Data 없음 | 전송 계층 큐 검사 | 새 Data 폐기 | 사유 없음 | 변경 없음 | `queue_full_drop_oldest_no_target_discard` |
  | M-37 | 프레임 크기 > min(레인 상한, 매니페스트 `max_frame_bytes`) | 전송 계층 프레임 검사 | 프레임 폐기 | 사유 없음 | 변경 없음 | `frame_oversize_discard` |
  | M-38 | Refuse `refuse_reason` 값 12(`quota_exceeded`, 예약·발생하지 않음) | 코어 Refuse 검사 | Refuse를 `temporarily_unavailable`로 정규화해 처리 | `temporarily_unavailable`(값 14) | 종료 | `refuse_reserved_reason_normalize` |

### SessionMode × 모듈 허용 매트릭스

| SessionMode | terminal | mic | camera | gamepad | clipboard | media.audio | session.direct | 신규 envelope 모듈 |
|---|---|---|---|---|---|---|---|---|
| Desktop | 금지 (N7) | 허용 (판정 통과 시) | 허용 (판정 통과 시) | 허용 (판정 통과 시) | 허용 | 허용 | 허용 | 허용 |
| Terminal (단독) | 허용 | 금지 | 금지 | 금지 | 금지 | 금지 | 허용 | 금지 |
| Application | 금지 | 금지 | 금지 | 금지 | 정책 따름 | 금지 (현 코드 미지원) | 허용 | 금지 |
| Extension | 금지 | 허용 (판정 통과 시, 위험 모듈 규칙 동일) | 금지 | 허용 (판정 통과 시) | 정책 따름 | 허용 | 허용 | 금지 |
| ViewOnly | 금지 | 금지 | 금지 | 금지 | 금지 | 허용 | 허용 | 금지 |
| DeviceAction | 금지 | 금지 | 금지 | 금지 | 금지 | 금지 | 금지 | 금지 |
| ModuleStandalone (단독) | 금지 | 금지 | 금지 | 금지 | 금지 | 금지 | 금지 | `session_modes`에 ModuleStandalone을 선언한 모듈만 허용 |

media.audio·session.direct 열은 2026-12-23 코드 대조 결과다. 보기 전용 오디오 허용은 `allowed_for_viewer`(crates/rete-link/src/host/session.rs:197)가 정하고, 직접연결은 DeviceAction 세션에서만 시작하지 않는다(crates/rete-link/src/host/streams.rs:502). Application 처리부는 Audio 요청을 무시한다(client/src-tauri/src/host/application.rs). Extension의 mic·gamepad는 허용이다(2026-12-23 결정). gamepad 입력은 view가 비어 있을 때만 막히고(client/src-tauri/src/host/session.rs:1178), mic는 입력 주입기가 있으면 허용되며 위험 모듈 규칙을 Desktop과 똑같이 적용한다. camera는 Extension에서 막는다(client/src-tauri/src/host/session.rs:1181). 값은 PRD-1 7장 `session_modes`와 같아야 한다.

모듈 요청은 반드시 세션 모드 게이트(`allowed_for_viewer()` 등 기존 게이트 포함)를 통과해야 한다. view-only 강등 직후의 모듈 요청 거부를 계약 테스트로 고정한다. 매트릭스에 없는 모듈(privacy, virtual display, annotation, host-mute 등)은 매니페스트의 `session_modes` 선언으로 허용 모드를 명시하고, 선언 없으면 Desktop에서만 허용한다. DeviceAction 모드 진입 자체도 `host_view_only` 잠금과 정책 판정을 통과해야 한다. 잠금이 걸린 호스트에서 DeviceAction으로 종료·재시작을 우회할 수 없어야 한다.


## 부록 C. extension_id 배정표 (동결)

광고 대상과 tombstone을 함께 배정한다. 번호는 한 번 배포되면 변경·재사용 금지다.

| extension_id | 모듈 | 비고 |
|---|---|---|
| 1 | `media.audio` | 기존 |
| 2 | `media.mic` | 기존, 파일럿 |
| 3 | `media.camera` | 기존 |
| 4 | `input.gamepad` | 기존 |
| 5 | `display.virtual` | 기존 |
| 6 | `display.privacy` | 기존 |
| 7 | `display.extension` | 기존 |
| 8 | `app.remote` | 기존 |
| 9 | `session.annotation` | 기존 |
| 10 | `clipboard.text-image` | 기존 |
| 11 | `clipboard.files` | 기존 |
| 12 | `terminal` | 기존, 파일럿 |
| 13 | `session.view-only` | 광고 제외 (tombstone) |
| 14 | `session.device-action` | 광고 제외 (tombstone) |
| 15 | `session.host-mute` | 광고 제외 (tombstone) |
| 16 | `session.direct` | 기존 |
| 17 | `console.web` | 광고 제외 (tombstone) |
| 18 | `console.tv` | 광고 제외 (tombstone) |
| 19 | `devices.address-book` | 광고 제외 (tombstone) |
| 20 | `system.update` | 광고 제외 (tombstone) |
| 1000 | `account.fleet` | 광고 제외 (tombstone) |
| 1001 | `policy.org` | 광고 제외 (tombstone) |
| 1002 | `audit.collect` | 광고 제외 (tombstone) |
| 1003 | `files.manager` | 신규 |
| 1004 | `automation.cli` | 광고 제외 (tombstone) |
| 1005 | `automation.mcp` | 광고 제외 (tombstone) |
| 1006 | `net.port-forward` | 신규 |
| 1007 | `session.recording` | 신규 |
| 1008 | `ops.wall` | 신규 |
| 1009 | `ops.power` | 신규 |
| 1010 | `relay.managed` | 광고 제외 (tombstone) |
| 1011 | `agent.headless` | 광고 제외 (tombstone) |
| 60000 | 합성 테스트 모듈 (Never) | 테스트 빌드 전용, 출하 금지 |
| 60001 | 합성 테스트 모듈 (DropOldest) | 테스트 빌드 전용, 출하 금지 |
| 60002 | 합성 테스트 모듈 (CoalesceLatest) | 테스트 빌드 전용, 출하 금지 |

광고 제외 모듈의 번호는 tombstone으로 보존하고 재사용하지 않는다. `ui.branding`은 wire 노출이 없어 번호를 배정하지 않는다(protocol None, tombstone 아님). 실제 광고 대상은 18종이다. 호스트 전용 모듈(`session.view-only` 등)은 호스트 정책 상태 누설을 막기 위해 광고하지 않으며, 판정은 요청 시점 상세 거부로 알린다. tombstone 번호는 배포 전이라도 재사용하지 않는다(문서 간 참조 안정성).

## 부록 D. variant 번호표 (동결)

기존 최대 번호는 HostMsg 28(`VirtualLayout`), ControllerMsg 24(`VirtualLayout`)이다(INVENTORY 3절, 현 코드 crates/rete-proto/src/session.rs:367·1191). 신규 번호는 HostMsg 29부터, ControllerMsg 25부터 배정한다. 폐기 번호는 재사용하지 않는다. 번호는 이 부록에만 두고 다른 절은 variant 이름으로 참조한다.

| 방향 | 번호 | variant | 레인 |
|---|---|---|---|
| HostMsg | 29 | `ModuleControl` | control |
| HostMsg | 30 | `ModuleBulk` | bulk |
| HostMsg | 31 | `CapabilityUpdate` | control |
| HostMsg | 32 | `ApprovalNotice` | control |
| HostMsg | 33 | `ModuleRefusal` | control |
| HostMsg | 34 | `ApprovalCancel` | control |
| ControllerMsg | 25 | `ModuleControl` | control |
| ControllerMsg | 26 | `ModuleBulk` | bulk |
| ControllerMsg | 27 | `CapabilityUpdate` | control |
| ControllerMsg | 28 | `ApprovalCancel` | control |
| ControllerMsg | 29 | `ApprovalNotice` | control |
| ControllerMsg | 30 | `ModuleRefusal` | control |

신규 variant payload 인코딩 동결: 기존 `HostMsg`/`ControllerMsg`와 같은 minicbor derive enum 인코딩을 쓴다. 각 신규 variant는 단일 필드 `#[n(0)]` 하나만 가지며, payload 배열은 그 필드 값으로 중첩한다(헤더 필드를 variant 필드로 펼치지 않는다). 즉 `ModuleControl`/`ModuleBulk`의 n(0)은 envelope 헤더 8원소 배열, `CapabilityUpdate`의 n(0)은 `[capability_generation: u32, capabilities: bstr]`, `ApprovalNotice`의 n(0)은 6원소 payload 배열, `ApprovalCancel`의 n(0)은 2원소 payload 배열, `ModuleRefusal`의 n(0)은 4원소 payload 배열이다. payload 배열 원소 수·타입이 다르면 그 메시지만 폐기하고 감사에 남긴다. golden-bytes 테스트로 variant 번호와 중첩 형태를 M0 게이트에서 고정한다.


## 부록 F. capability 광고 내부 스키마 (동결)

`capabilities` 필드는 CBOR bstr이며, 내용은 아래 배열의 CBOR 인코딩이다.

- 광고 본문은 항목들을 원소로 갖는 CBOR 배열 하나다: `[항목, 항목, ...]`. 배열 헤더가 항목 개수를 정하며, 빈 광고(항목 0개)는 빈 배열 `0x80`이다. 항목은 extension_id 오름차순, 중복 금지. 배열 뒤 후행 바이트가 있으면 광고 전체를 거부한다.
- 항목: 배열 `[extension_id: u16, wire_min: u16, wire_max: u16, roles: u8, actions_host: u16, actions_controller: u16]`.
- `roles` 비트: 1=host, 2=controller. `actions_host`/`actions_controller`는 역할별 액션 비트셋(u16)이다. roles에 없는 역할의 비트셋이 0이 아니면 항목을 무시한다. 광고자 역할 필터(8장 광고 절)에 따라 roles에는 광고자 역할 비트 하나만 서야 하며, 그 외 형태의 항목은 무시한다. 액션 영문 이름은 부록 I 표의 식별자를 쓴다.
- `session_range`는 배열 `[min: u16, max: u16]`이다.
- canonicalization: definite-length만 허용(indefinite-length 배열·bstr 금지), 정수·길이는 최단형, 후행 바이트 거부, 중첩 bstr 금지, Option은 null 인코딩(생략 금지). 위반 시 광고 전체 거부.
- 모르는 extension_id와 tombstone ID 항목은 무시한다(광고 전체를 거부하지 않는다). `roles` 미정의 비트와 `roles=0`, `wire_min=0`, `wire_min > wire_max` 항목은 무시한다.
- 액션 비트 위치는 이 PRD 부록 I의 모듈별 액션 인덱스를 따르며, 표 변경은 해당 모듈 wire 버전 증가를 동반한다. 광고의 wire 범위가 액션 표 세대를 특정한다. 갱신 canonicalization 위반 시 갱신만 폐기하고 이전 광고를 유지한다.
- 동세대 CapabilityUpdate는 폐기한다(세대가 같거나 낮으면 무시). 갱신 광고에도 4KiB·64개 예산을 적용한다.
- `CapabilityUpdate` payload는 `[capability_generation: u32, capabilities: bstr]`이며 광고 본문과 같은 인코딩을 쓴다. 초기 광고 세대는 0이며 첫 갱신은 1이다. envelope_generation·approval_generation과 별개다.

## 부록 G. 사유 코드 숫자표와 kind×레인 허용표 (동결)

사유 코드 숫자 배정 (`refuse_reason: u8`):

| 값 | 사유 | 값 | 사유 |
|---|---|---|---|
| 1 | `not_included` | 8 | `peer_unsupported` |
| 2 | `disabled_local` | 9 | `platform_unavailable` |
| 3 | `dependency_unavailable` | 10 | `module_busy` |
| 4 | `policy_denied` | 11 | `session_mode_forbidden` |
| 5 | `approval_denied` | 12 | `quota_exceeded`(예약, 발생하지 않음) |
| 6 | `entitlement_required`(ui.branding 전용) | 13 | `audit_unavailable` |
| 7 | `entitlement_expired`(ui.branding 전용) | 14 | `temporarily_unavailable` |

모르는 사유 코드값은 `temporarily_unavailable`로 취급한다. 사유 6·7은 `ui.branding` 상품 판정에서만 발생하고, 12(`quota_exceeded`)는 예약 번호로 발생하지 않으며 재사용하지 않는다. 상세 Deny 사유 채널은 모듈 종류를 따른다: envelope 모듈은 헤더 `refuse_reason`으로, 기존 variant·단독 세션 모듈은 Confirm 뒤 control 레인 `ModuleRefusal` 메시지(양방향 variant, payload `[extension_id: u16, subsession_id: u32, terminal_id: u32, reason: u8]`)로 싣는다(원본은 8장 거부 사유 정보량 절). terminal_id 규칙은 8장 거부 절을 따른다. verdict에는 상세 사유를 싣지 않는다. 정보량 제한 상대에게는 `ModuleRefusal`을 보내지 않고 coarse 종료만 한다. envelope 헤더 뭉개기는 8장 규칙을 따른다.

모듈별 protocol 수치표 (동결). 매니페스트 `protocol` 수치의 원본이며 extension_id는 부록 C를 따른다. 초기 wire 범위는 전 광고 모듈 wire_min=wire_max=wire_security_floor=1이다(부록 I). envelope를 쓰지 않는 기존 variant 광고 모듈은 lanes=[], max_frame_bytes=0, queue_bytes=0, drop_policy=Never, max_subsessions=0으로 선언하며 0은 envelope 수치 미적용 표시다. envelope 모듈은 아래 표 값을 그대로 선언하고, 표와 다르면 매니페스트 검증 실패다. `coalesce_key`는 합성 테스트 모듈 60002(`synthetic-coalesce`)만 선언하고 나머지 전 모듈은 None이다. Bulk 레인 없는 모듈은 drop_policy=Never만 선언할 수 있다.

| 모듈 | lanes | max_frame_bytes | queue_bytes | drop_policy | max_subsessions |
|---|---|---|---|---|---|
| `files.manager` | Control, Bulk | 2097152 | 8388608 | Never | 4 |
| `net.port-forward` | Control, Bulk | 2097152 | 4194304 | Never | 16 |
| `session.recording` | Control, Bulk | 2097152 | 8388608 | Never | 2 |
| `ops.wall` | Control | 65536 | 262144 | Never | 1 |
| `ops.power` | Control | 65536 | 65536 | Never | 1 |
| 합성 테스트 모듈 (60000) | Control, Bulk | 2097152 | 1048576 | Never | 4 |
| 합성 테스트 모듈 (60001) | Control, Bulk | 2097152 | 1048576 | DropOldest | 4 |
| 합성 테스트 모듈 (60002) | Control, Bulk | 2097152 | 1048576 | CoalesceLatest | 4 |

kind×variant 허용표: Open/Accept/Refuse/Close는 `ModuleControl`(control 레인)만, Data는 `ModuleBulk`(bulk 레인)만 허용한다. kind별 필드: Open은 payload 필수·refuse_reason/negotiated null, Accept는 negotiated 필수·payload/refuse_reason null, Refuse는 refuse_reason 필수·payload/negotiated null, Close/Data는 payload 허용·refuse_reason/negotiated null이다. `envelope_generation`은 1에서 시작하고 상대 값을 echo한다. Open payload는 `Option<bytes>`의 non-null 값이어야 하며, 그 bytes 내부가 canonical CBOR 맵(텍스트 문자열 키, definite-length, 키는 인코딩 바이트 길이순·동률이면 바이트 사전순, 중복 키 금지, 중첩 깊이 최대 4)이어야 한다. canonical CBOR 맵 키 순서의 원본은 이 규칙이며 PRD-1 `params_hash`와 PRD-3 정책 번들 맵도 이를 따른다. 파라미터가 없는 모듈은 빈 맵(`0xa0`)을 싣는다. 배열·스칼라 파라미터는 금지한다. 코어는 맵 키를 해석하지 않되(opaque) canonical 맵 형태만 검증한다. params_hash는 payload bytes 그 자체의 SHA-256이며 PRD-1 판정 절과 동일하다. null payload·맵 아님·canonical 위반 Open은 Refuse(`temporarily_unavailable`)로 거부하고 감사에 남긴다. 선행 Data 규칙은 양방향 대칭이다: Data는 bulk 레인으로만 보내고, 보류 대상은 Open을 보냈거나 받은 Accept 대기 중 subsession이다. Open 전 Data와 미지 subsession Data는 폐기한다. responder의 Accept 전 Data 송신은 허용한다(opener 금지 규칙의 예외). 상한 초과분은 오래된 프레임부터 폐기하되, `drop_policy: Never` 모듈은 opener가 Close로 하위 세션을 실패 확정한다. 양쪽 모두 Accept 전 도착 Data를 subsession당 최대 16프레임·총 4MiB·상대당 8MiB·호스트 전체 16MiB까지 보류한다. 보류 시간 상한은 5초이며 초과·만료분은 폐기한다. Never 모듈은 만료 폐기도 opener가 Close(`temporarily_unavailable` 사유 동봉, 재시도 가능)로 승격해 하위 세션을 실패 확정한다. opener 위반 송신 Data는 폐기한다. 상한 모집단은 상대 단위다. 보류 중 Close·Refuse 도착 시 보류분을 폐기하고, envelope_generation 불일치 Data는 보류하지 않는다. 보류 중인 subsession은 max_subsessions에 계수한다. 보류 만료 시 Never 모듈은 opener Close 승격이 우선하고, 그 외 모듈은 Data만 폐기하고 하위 세션은 open timeout까지 유지한다. 함께 만료되는 후속 프레임도 승격 대상이다. Close payload는 null이거나 사유 코드 이름 하나의 UTF-8 바이트(최장 사유 코드 이름 길이 이하)이며 후행 데이터는 금지한다. 모르는 사유 문자열·비UTF-8 payload는 `temporarily_unavailable`로 취급하되 하위 세션은 그대로 종료한다. 상태 전이는 `Open → Pending → Accept/Refuse/Close → Active → Close`이며 전이표가 원본이다: Open에서 승인 필요 시 Pending, Pending에서 승인 시 Accept, 거부·만료 시 Refuse, Pending 중 Close 시 종료, Open 대기에서 Accept 수신→Active, Refuse 수신→종료, Close 수신·송신→종료, open timeout→종료(`peer_unsupported` 취급)이고, Active에서 Close 수신·송신→종료, Refuse 수신→Close를 송신하고 종료한다. 종료 뒤 도착한 Data·Accept는 envelope_generation 대조로 폐기한다. Active 이후 Never 모듈 bulk overflow는 Close로 종료한다. Accept 전 opener Close를 받은 responder는 하위 세션을 종료한다. 보류 기산점은 첫 프레임 도착이다. opener 측 만료 종료는 Close다. Never 만료 승격은 보류 중인 opener가 송신하며 Active 이후 도착한 Refuse는 Close로 처리한다. 상한 초과 승격도 opener가 송신한다. 상한 초과 검사가 만료 검사보다 먼저다. control 레인으로 도착한 Data는 kind×레인 위반으로 폐기한다. envelope payload는 Option<bytes>이며 negotiated·refuse_reason과 함께 CBOR null로 인코딩한다(생략 금지). kind별 wire_version: Open은 opener 최대값, Accept/Data/Close는 선택값 echo, 선택 전 Refuse는 opener 최대값 echo다. 보류 Data는 Accept의 선택값과 대조해 불일치 시 폐기한다. Close/Data payload null을 허용하고 Close payload는 종료 사유 문자열이다. 모르는 kind는 폐기하고 Refuse를 회신하지 않는다. capability_generation(u32)·envelope_generation(u16)·approval_generation(u16)은 서로 별개 이름공간이며 값 비교는 같은 이름공간 안에서만 한다. 초기 광고 세대는 0이며 첫 갱신은 1이다. 초기 광고 포함 여부는 8장 겹침 셀 판정표를 따른다. append Option은 null 인코딩이다. canonical 맵 위반 Open은 위 규칙대로 Refuse로 거부한다. negotiated 무효값 규칙: `negotiated.selected_wire`가 선택값의 원본이며 Accept 헤더 `wire_version`은 그 echo여야 한다. 둘이 다르거나, `selected_wire`가 opener가 광고한 wire 범위 밖이거나 `wire_security_floor` 미만이거나, `expires_in_secs=0`이거나 `subsession_limit=0`인 Accept는 무효로 폐기하고 opener가 Close(`temporarily_unavailable`)로 하위 세션을 종료한다. Active 이후 Data·Close의 `wire_version`이 `selected_wire`와 다르면 그 프레임을 폐기한다(Data는 버리고, Close는 종료로 인정하지 않으며 하위 세션은 유효한 Close·만료·timeout까지 유지한다). Refuse의 wire_version 규칙은 위 kind별 규칙을 따른다.

헤더 필드 5 `negotiated` 인코딩은 배열 `[selected_wire: u16, read_only: bool, expires_in_secs: Option<u32>, subsession_limit: u8]`이며 constraints를 평탄화한 것이다. expires 기산: responder 만료 시각은 Accept 송신 시각+`expires_in_secs`, opener 만료 시각은 Accept 수신 시각+`expires_in_secs`이며 먼저 만료되는 쪽이 Close로 종료한다. 헤더 배열은 8원소로 동결하며 없는 필드는 null로 싣는다. minicbor derive는 끝쪽 None을 자르므로 직접 쓴 인코더가 필요하다. 후행 원소는 디코더가 건너뛴다(M0-22 합성 디코더로 확인). Close·Refuse envelope_generation 불일치는 폐기한다. envelope_generation 첫 값은 1이며 responder는 Open의 값을 echo하고 Data마다 대조해 불일치 시 폐기한다. wrap 규칙은 8장 하위 세션 절을 따른다.

## 부록 I. 모듈별 액션 인덱스 (동결)

광고 항목은 역할별 비트셋 두 개(`actions_host`, `actions_controller`)를 싣는다. 부록 I 표의 비트 위치다. 액션 이름 어휘는 아래 표의 영문 식별자(`play` 포함)이며 부록 I 순서와 `advertised_actions` 순서 일치를 매니페스트 검증이 강제한다. 비트 생성 입력은 컴파일 포함·플랫폼·역할·런타임 토글·정책 강제 비활성화다. 상품 판정은 비트에 넣지 않는다. 정책으로 꺼진 경우와 사용자가 끈 경우를 구분하지 않고 비트 0으로 갱신해 지원 중단으로만 알린다. 비트가 없으면 그 액션은 `peer_unsupported`다. 플랫폼 미지원 역할은 roles 비트도 함께 끄며, 양쪽 역할 모두 미지원이면 항목을 광고에서 제외한다. 역할별 액션 비트셋의 빈 자리는 0 비트로 표현한다. 역할별 생성: host 비트셋은 호스트 역할 수용 액션, controller 비트셋은 컨트롤러 역할 수용 액션만 세운다. 비트는 요청자가 상대에게 요청할 수 있는 액션을 뜻한다. 광고자는 자기가 수용할 수 있는 요청 액션 비트를 세운다. 초기 wire 범위는 전 모듈 [1,1]이다. 표 변경은 해당 모듈 wire 버전 증가를 동반한다. 매니페스트 `actions[]`(app_action 소유권)와 광고 비트셋은 별개이며 이름은 `advertised_actions`로 구분한다.

| 모듈 | 비트 0 | 비트 1 | 비트 2 |
|---|---|---|---|
| `terminal` | `open-shell` (host) | `send-input` (host) | `resize` (host) |
| `media.mic` | `receive` (host) | `send` (controller) | — |
| `media.camera` | `send` (host) | `receive` (controller) | — |
| `clipboard.text-image` | `read` (host/controller) | `write` (host/controller) | — |
| `clipboard.files` | `read` (host/controller) | `write` (host/controller) | — |
| `app.remote` | `launch` (host) | `terminate` (host) | — |
| `display.virtual` | `create` (host) | `remove` (host) | — |
| `input.gamepad` | `input` (host) | `rumble` (controller) | — |
| `media.audio` | `play` (controller) | `send` (host) | — |
| `display.privacy` | `apply` (host) | `release` (host) | — |
| `display.extension` | `connect` (host) | `release` (host) | — |
| `session.annotation` | `draw` (host/controller) | `erase` (host/controller) | — |
| `session.direct` | `direct` (host/controller) | `relay` (host/controller) | — |
| `files.manager` | `list` (host) | `transfer` (host) | `delete` (host) |
| `net.port-forward` | `open` (host) | `close` (host) | — |
| `session.recording` | `start` (host/controller) | `stop` (host/controller) | — |
| `ops.wall` | `view` (controller) | `control` (controller) | — |
| `ops.power` | `restart` (host) | `shutdown` (host) | `sleep` (host) |

괄호는 수용 역할이다. 플랫폼 미지원 역할은 roles 비트를 끄고 해당 역할 비트셋을 0으로 둔다. 초기 광고의 disabled 모듈은 비트 0으로 포함하되, 미지원이면서 disabled인 겹치는 경우는 8장 겹침 셀 판정표대로 광고에서 제외한다.
