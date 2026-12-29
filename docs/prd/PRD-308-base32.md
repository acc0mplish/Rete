# PRD-308 관리 OTP Base32 등록 입력 (#147)
앱 잠금이 열린 관리 빌드에서 등록 정책이 허용할 때만 수동 Base32 비밀을 로컬 키체인 신규 추가 경로에 전달한다. 실제 사용자 자격 증명, 키체인 호출·화면 노출·로그·파일과 자동 입력은 금지. 테스트는 가짜 저장소만 사용한다.
- B1 client/src-tauri/src/totp.rs와 Cargo.toml, Cargo.lock만. 기존 잠금 등록 경로 재사용. 기존 lockfile의 data-encoding 2.11.1 BASE32_NOPAD_NOCASE와 zeroize 1.9.1 사용. 오프라인으로 기존 rete 직접 의존 두 줄만 lockfile에 추가. fn register_base32_with(profile:&[u8;16], encoded:&[u8], policy:Option<&str>, unlocked:impl FnMut()->bool, add:impl FnOnce(&[u8;16], &[u8])->bool)->bool. 0 프로필·금지·잠금은 디코딩 전 차단. 32~103바이트 ASCII RFC4648 A-Z a-z 2-7 패딩 없는 형태만, 잔여 비트 비정규 거부. decode_len 후 20~64바이트 범위 확인 및 Zeroizing 고정 버퍼에 decode_mut, 평문 복사·문자열 생성 금지. 저장 직전 잠금 재확인하고 register_with 호출. 기존 macOS register는 바이트 대신 위 Base32 입력 경로를 사용해 동일한 빌드 정책과 FFI 호출. 외부 커맨드·UI 노출 금지. 기존 display는 그대로. 실패 bool만.
- B2 client/src-tauri/src/totp_tests.rs만. 공개 RFC 시험 자료로 대소문자, 잘못된 패딩·공백·비ASCII·모호한 숫자·잔여비트·길이·정책·도중 잠금과 중복 거절, 성공 시 저장 1회. 실제 키체인·실제 코드·민감 자료·로그 금지. 합성 입력값도 실패 출력에 넣지 말 것.
독립 신규 함수와 테스트 병렬 작성. 메인 Rust 단위 시험·비활성 검사와 관리 빌드 검증. 주소록·URI 등록·실제 사용 감사는 별도다.
검토 반영. decode_mut에는 전체 고정 배열이 아니라 길이를 검증한 &mut buffer[..decoded_len] 슬라이스를 전달한다. 반환 길이도 일치해야 한다.
