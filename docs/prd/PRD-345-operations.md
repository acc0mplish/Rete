# PRD-345 · 관리형 macOS OTP 조회와 잠금 해제 수명

#147 #141 #65 · 앱 잠금과 관리형 OTP가 모두 활성인 macOS 제어기에서만 사용자 확인과 로컬 표시 작업을 연결할 기반을 마련한다. 사용자의 실제 키체인과 인증 수단은 시험에서 사용하지 않는다. 등록·표시 대화상자 및 주소록 연결은 후속 범위다. 시크릿·코드·프로필을 WebView, 로그, 설정 파일, 백업, 클립보드 또는 원격 서비스에 노출하지 않는다.

## 검증 기준

1. SecItemCopyMatching 조회는 기존 등록과 동일한 service, 16바이트 불투명 프로필의 소문자 hex 계정, Data Protection Keychain, 동기화 안 함, 잠금 해제 시 이 기기에서만 접근 가능한 generic password로 제한한다. 영 프로필·NULL을 거부한다. 항목은 1개만 허용하고 비대화식으로 조회한다. 없거나 잘못된 속성, 길이·유형 오류·잠긴 키체인은 실패로만 반환한다. 읽기가 항목을 추가·갱신·삭제하지 않는다.
2. 네이티브 조회 함수 int rete_otp_read(const unsigned char *profile, unsigned char *out, size_t capacity)는 고정 64바이트 출력 버퍼만 받는다. 허용된 20~64바이트를 복사할 때만 길이를 반환하고 나머지는 0을 반환한다. 올바른 출력 버퍼의 초기 내용은 실패를 포함해 0으로 지운다. Objective-C 소유의 평문 사본을 불필요하게 만들지 않는다. Rust는 Zeroizing 버퍼와 실패·재잠금 후 코드 미반환을 보장한다.
3. Rust 조회→표시 결합은 등록 금지 정책에서도 기존 프로필 조회가 가능한 정책을 따른다. 정책 미지·잠금·영 프로필이면 조회도 하지 않는다. 조회 직후부터 기존 display_managed를 통해 감사 완료, 30초 시간 구간, 잠금 여부를 다시 확인하고 소비 직전에 다시 검사한다. 유효한 코드는 네이티브 내부 콜백에만 일시적으로 빌려 주며 반환은 bool만 가능하다. 소비 후 코드를 지운다. 기존 등록 승인 규칙을 보존한다.
4. 본인 확인 시도와 인증 성공 후 허용된 작업에는 서로 다른 수명 상태가 있다. 독립 Rust 상태에서 새 본인 확인이 시작되거나 취소·가림·재잠금되면 이전 확인과 허용을 무효화한다. 뒤늦은 성공, 중복 완료, 이전 세대 재사용, 시간 역행·만료, 수명 범위 0초·24시간 초과를 거부한다. 단조 시계를 주입해 시험한다. 외부에서 true를 전달해 허용 상태로 만들 수 없다.
5. 이번 변경에는 별도의 등록·표시 IPC, 시크릿을 전달하는 호출, 실제 키체인 명령 실행을 추가하지 않는다. 잠금 해제와 본인 확인을 직접 연결하는 작업은 UI 잠금 경계와 키체인·표시 수명 동작을 함께 검증할 수 있는 후속 단계에서 처리한다. 설치본 프로필은 앱 밖에서 가져오지 않는다. 개인·웹·비관리 빌드는 현재 동작을 유지한다.

## 파일과 API

모든 경로는 client/src-tauri/src 아래다. 새 파일 각각 200줄 이내. 새 모듈이 외부에 공개되지 않게 한다. 검증 대상은 합성 시크릿·주입한 메모리 저장소 및 비대화형 빌드·링크로 제한한다.

- C1은 totp_store.m 단독으로 위 조회 ABI와 기존 등록의 계정 식별자 공통화를 담당한다. 기존 저장소의 일회 추가·실패 처리 및 비대화식 LocalAuthentication 설정을 보존한다.
- C2는 totp.rs와 totp_read.rs만 소유한다. totp.rs의 #[path = "totp_read.rs"] mod read 및 #[path = "otp_session.rs"] mod session에 필요한 cfg를 추가한다. read 모듈이 보유할 테스트 경계는 fn read_with(profile: &[u8;16], policy: Option<&str>, unlocked: impl FnMut()->bool, load: impl FnOnce(&[u8;16], &mut [u8;64])->i32, display: impl FnOnce(&[u8], &mut dyn FnMut()->bool)->Option<[u8;6]>, consume: impl FnOnce(&[u8;6])->bool)->bool 이다. 실제 macOS 관리 빌드에서만 등록된 계정 조회와 display_managed를 조합한다. 앱 내부용 단일 진입점과 #[cfg(test)] #[path = "totp_read_tests.rs"] mod tests;를 제공한다. 파일 배치에 맞는 실제 경로를 확인한다. 기존 시험 모듈 보존.
- C3은 totp_read_tests.rs 단독으로 super::read_with를 주입 시험한다. 정상·실패·중간 재잠금·잘못된 길이·영 프로필·소비 실패·감사 거부에서 호출 횟수와 결과를 대조한다. 실제 키체인·시계·인증·시드 사용 금지.
- C4는 otp_session.rs와 otp_session_tests.rs만 소유한다. 후속 연결에 필요한 작은 상태 전이 모델과 단위 시험을 제공한다. 시각을 주입한다. 전역 변수·실제 인증·Tauri 호출·외부로 보내는 토큰을 추가하지 않는다.
- 메인은 macOS 기본·관리형 허용/거부 빌드와 한정된 Rust 시험, 심볼 검사 및 독립 검토 2회를 수행한다. 실제 저장·발급 화면이 동작한다고 보고하지 않는다.

## 독립 검토 반영 · 이 절이 우선

- C2는 실제 생산 경로의 표시 코드를 생성할 때부터 Zeroizing<[u8;6]> 안에 쓴다. 관리형 코드의 생성·전달·소비 과정에서 [u8;6] 값을 복사하거나 문자열화하지 않는다. 기존 테스트 전용 display 및 totp_audit_tests.rs의 display_at 반환 형식은 cfg(test) 경계에서만 유지해 기존 기대값을 보존한다. C2에 totp_audit_tests.rs의 그 어댑터 수정만 추가한다. 실패·조기 반환 시에도 키와 코드의 임시 복사본을 최소화한다.
- C2와 C3은 read_with(profile,policy,unlocked,load,display,clock,consume)로 합의한다. load, consume, policy 및 profile 형식은 위와 같다. display는 FnOnce(&[u8], &mut dyn FnMut()->bool) -> Option<Zeroizing<[u8;6]>>, clock은 FnMut()->Option<u64>로 초를 반환한다. 표시 함수 호출 직전과 소비 직전 시각을 확인하고, 역행·실패·30초 구간 전환 시 소비를 거부한다. 소비 전 권한을 다시 확인한다. 읽기와 표시 콜백은 시험용 비공개 구현 세부이다.
- 실제 macOS 진입점은 임의 bool이나 공개된 unlocked 콜백을 받지 않는다. C4의 session::Grant와 session::Sessions 인스턴스를 받아 같은 수명인지 확인하는 내부 전용 함수만 허용한다. C4는 pub(super) struct Sessions 및 Grant를 제공한다. Sessions는 Default로 시작한다. sessions.current(grant: &Grant, now: std::time::Instant) -> bool은 세대·유효시간·발급 주체 일치를 확인한다. 내부 가변 상태를 동기화하고 잠금 중에도 재진입·교착이 없도록 호출자 콜백을 잠금 안에서 실행하지 않는다. C4가 나머지 내부 API를 설계한다. Grant의 필드를 외부에 공개하지 않으며 임의 true로 발급하지 않는다. 현재 승인 흐름이 연결되지 않았으므로 실제 OTP 명령 노출과 IPC는 금지한다.
- C1은 질의 반환 속성 및 데이터 확인에 kSecReturnAttributes·kSecReturnData, 비대화식 설정과 정확한 저장소 범위를 사용한다. 반환된 계정·서비스·접근성·동기화 속성·자료 타입과 길이를 대조한다. 필요한 속성이 없거나 일치하지 않으면 거부한다. C5는 client/src-tauri/tests/otp_keychain.m만 담당한다. 등록 구현을 포함하기 전에 시스템 헤더를 로드하고 SecItemCopyMatching, SecItemAdd를 테스트 더블로 바꾼다. 테스트에서 시스템 저장소 함수로 연결되지 않는 것을 nm으로 확인한다. 안전한 합성 질의·응답으로 정상·실패·반환 속성 누락/불일치·길이와 실패 시 0 초기화를 대조한다. 실제 OS 사용자 인증 및 키체인 접근은 하지 않는다. 실패 시 비밀·코드 원문을 출력하지 않는다.
- C2는 read 모듈의 pub(super) fn read_managed(profile: &[u8;16], sessions: &super::session::Sessions, grant: &super::session::Grant, consume: impl FnOnce(&[u8;6])->bool)->bool을 관리 빌드에만 둔다. read_with 내 주입 경계나 호출자 지정 플래그가 이 진입점에 노출되지 않도록 한다. C2·C4는 새 파일에서만 필요한 선언을 추가하며 기존 테스트·제어기 설정은 그대로 둔다.
