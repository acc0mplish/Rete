# M0-22 실측 결과: SESSION 2 바이트를 받은 SESSION 1 코드의 동작

- 실측일: 2026-12-23. 대상: airhand@f7d4a90의 `crates/`(이후 변경 없음), minicbor 2.3.1, minicbor-derive 0.19.5.
- 방법: 수신 쪽은 출하 코드(`respond`, `Initiator::finish`)를 그대로 쓰고 송신 바이트만 합성했다. 메모리 파이프로 실제 Noise 핸드셰이크를 끝까지 수행했다. 실제 네트워크와 릴레이는 거치지 않았다.
- 재현: `cargo test -p airhand-link --lib m0_22`, `cargo test -p airhand-proto --test envelope_spike`

## 판정

| 판정 | 결과 | 후속 이슈 |
|---|---|---|
| ① append 필드 | **성립** | M0-13·M0-14·M0-23 착수 가능 |
| ② mode=6 | **기대 동작과 일치** | M0-16 착수 가능 |
| ③ Refusal 5 | **기대 동작과 일치** | M0-16 착수 가능 |
| 헤더 후행 원소 | **건너뜀 확인**(합성 디코더) | M0-15 착수 가능 |

## ① append 필드

분모는 방향별 append 필드 2개의 부분집합 3종씩, 모두 6종이다. 이슈 원문의 "부분집합 7종"은 세 필드가 한 메시지에 모두 있다고 본 계산이며 성립하지 않는다(`session_range`는 intro에만, `selected_session_version`은 verdict에만 있다). 둘 다 null인 경우도 추가로 쟀다.

- intro 방향: Known·First·Pairing 세 패턴 모두 호스트가 `Refusal::Incompatible` verdict로 거부한다. capability 4,096바이트에서도 같다.
- verdict 방향(Known 패턴): 컨트롤러가 `Problem::PeerIncompatible { peer: 2, ours: 1 }`로 끝난다. `refused`가 null이든 Incompatible이든 같다.
- 대조군: 같은 바이트에서 version만 1로 바꾸면 양방향 모두 수락하고 기존 필드를 정확히 읽는다. 따라서 거부 원인은 디코딩 실패가 아니라 버전이다.

인코딩 조건: version=2, 배열 길이 12(intro)·4(verdict), 없는 필드는 null, `privacy`·`mode`는 기본값도 기록. 아래 바이트를 테스트 `session_2_bytes_are_pinned`가 고정한다.

| 메시지 | 공통 앞부분 | 필드 있음/없음 | 꼬리 |
|---|---|---|---|
| intro | `8c02 6363746c 6474657374 85181e190fa0190438f500 f5 80 f4 f4 f6 f6` | range만 | `820203 f6` |
| | | capability만 | `f6 488186010101020000` |
| | | 둘 다 | `820203 488186010101020000` |
| | | 둘 다 없음 | `f6 f6` |
| verdict | `8402 f6`(수락), `8402 00`(Incompatible) | selected만 | `02 f6` |
| | | capability만 | `f6 488186010101020000` |
| | | 둘 다 | `02 488186010101020000` |
| | | 둘 다 없음 | `f6 f6` |

## ② mode=6 (ModuleStandalone)

세 패턴 모두 호스트가 평문 `HandshakeReply{error: Malformed}` 한 프레임만 보내고 verdict 없이 끝난다. 같은 호스트의 다음 일반 세션은 정상이다. 현 컨트롤러 표시는 일반 실패(`end-to-end handshake failed: Malformed`)다.

## ③ Refusal 5

`Unknown(5)`로 디코딩되고 컨트롤러는 일반 거부 오류로 끝난다. 다만 실제 SESSION 2 호스트가 보내면 버전 검사가 먼저라 `PeerIncompatible`이 되고 값 5까지 읽지 않는다.

## 헤더 후행 원소

8원소 헤더 뒤에 정수, null, bytes, 문자열, 중첩 배열, 맵, 길이 미정 배열, 여러 원소를 붙여도 기존 필드를 정확히 읽고 다음 프레임 위치도 맞다. 잘린 후행 원소는 오류다. 현 디코더는 신규 variant(HostMsg 29·30, ControllerMsg 25·26)를 모르는 메시지로 건너뛴다.

## 새로 발견한 문제

1. **버전 불일치가 구 호스트의 페어링을 잠근다.** 신 컨트롤러가 올바른 페어링 코드를 넣어도 버전이 다르면 구 호스트는 페어링 실패로 센다. 5회면 잠기고, 버전이 맞는 컨트롤러도 호스트 사용자가 코드를 바꿀 때까지 페어링할 수 없다. mode=6도 같다. 이미 배포된 호스트는 고칠 수 없으므로 신 컨트롤러가 재시도를 막아야 한다(M0-14).
2. **minicbor derive로는 고정 길이 배열을 만들 수 없다.** 끝쪽 `None`을 잘라 8원소 헤더가 6–7원소로 나간다. 디코딩은 양쪽 모두 되지만 "항상 12·4·8원소" 규칙을 지키려면 인코더를 직접 써야 한다(M0-13·M0-15·M0-23).

## 확인하지 않은 것

- verdict 방향의 First·Pairing 패턴. 디코딩과 버전 검사 코드는 Known과 같다.
- 실제 SESSION 2 구현, 릴레이 경유 연결, 모바일·웹 빌드. M0-14 매트릭스가 맡는다.
