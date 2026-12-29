# PRD-301 로컬 OTP 생성과 사용 감사 경계 (#147)
관리 빌드 전용 네이티브 엔진을 만든다. 기존 ring 0.17 HMAC SHA1, 30초, 6자리 TOTP. 키체인 연결 전이라 UI와 IPC를 열지 않는다. 실제 비밀·인증·파일·네트워크 사용 금지. 개인 모드 불변.
- B1 client/src-tauri/src/totp.rs 및 lib.rs만. cfg(any(test,rete_managed_otp_policy))로 비공개 모듈 등록. pub(super) enum Operation { Register, Display }와 pub(super) fn authorized(op: Operation, registration: Option<&str>, unlocked: bool) -> bool. None·기타·잠금은 모두 차단, deny 정책은 등록 차단, allow만 등록 허용. pub(super) fn display(secret: &[u8], unix_seconds: u64, registration: Option<&str>, unlocked: impl FnMut() -> bool, audit: impl FnOnce() -> bool) -> Option<[u8;6]> 반환은 ASCII 6자리. 20~64바이트만 허용. 잠금·정책을 검사한 뒤 코드·키·사용자 정보 없는 audit() 성공과 잠금 재확인 후만 계산. 디버그 출력·저장·복사·임의 인증 로직 금지. #[cfg(test)] #[path="totp_tests.rs"] mod tests; 포함. 실제 앱 잠금·키체인·감사 저장 연동은 별도이며 기존 UI의 사용 불가 유지.
- B2 client/src-tauri/src/totp_tests.rs만. super API 사용. 공개 RFC 6238 SHA1 벡터 하위 6자리와 30초 경계, 선행 0, 정책·잠금·감사 실패·감사 중 잠금·키 길이·호출 횟수. 실제 사용자 정보 금지.
독립 신규 코드와 테스트 병렬 작성 후 메인 cargo test --locked --lib totp 검증. 실제 등록·표시·영속 감사 조건은 닫지 않는다.
검토 반영. 테스트 빌드 외에 관리 OTP 활성·기본 비활성 각각 cargo check --lib로 컴파일 경계를 확인한다.
