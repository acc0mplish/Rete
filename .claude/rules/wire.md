---
paths:
  - "crates/airhand-proto/**"
  - "crates/airhand-link/**"
---

# 프로토콜을 고칠 때

- 새 variant 번호는 PRD-2 부록 D, SessionMode·Refusal 값은 PRD-2 8장 "단독 모듈 세션 협상" 표에서 가져온다. 둘 다 동결된 표다. 표에 없거나 표를 바꿔야 하면 멈추고 사용자에게 묻는다.
- 기존 필드의 번호와 타입은 바꾸지 않고 뒤에 append만 한다(PRD-2 8장 명시 거부의 성립 조건).
- minicbor derive는 끝쪽 `None`을 잘라 낸다. 길이가 고정된 배열(intro 12, verdict 4, envelope 헤더 8)은 인코더를 직접 쓴다(`docs/prd/M0-22-result.md`).
- `ControllerIntro`·`HostVerdict`의 SESSION 2 인코딩은 M0-23에서 동결됐다. 배열 길이와 필드 순서를 바꾸지 않는다.
- CBOR 핸드셰이크와 세션 메시지는 `crates/airhand-proto/tests/`의 `v10.rs`·`session2.rs`·`golden/`과 `crates/airhand-link/src/secure/m0_22.rs`가 바이트로 고정한다. 자동 갱신은 없다. golden 기대값은 구현 출력이 아니라 PRD에서 따로 계산한다.
- UI 명령·이벤트 JSON과 미디어 패킷을 바꾸면 `AIRHAND_UPDATE_FIXTURES=1 cargo test -p airhand-link --test protocol`로 픽스처를 다시 만들고 TypeScript, Kotlin, Swift 쪽도 맞춘다(`docs/development.md` "One protocol, four implementations").
