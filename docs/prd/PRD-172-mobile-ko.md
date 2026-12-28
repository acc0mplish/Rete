# PRD-172 · 모바일 연결과 화면 공유의 한국어 안내 (#73)
Android·iOS 사용자가 제어기와 화면을 보여 주는 기기 역할, 시청 전용 제한, 페어링 확인, 권한과 공유 중단 이유를 한국어로 구분한다. 모바일 보고 #77 #78은 CMP-07 선행 대기. 관리 수신 계약은 windows/macos/linux 전용이다. 이번 독립 언어 작업은 앱 내 기존 동작의 안내에 한정한다. OS 권한·공유 시작·입력·인증·개인 정보·방송 상태·조직 등록·보고 변경 없음.
- W1 Android android/app/src/main/ 아래 java/app/rete/android/data/Stores.kt AppLanguage에 KOREAN("ko")와 ko 및 ko-KR 인식, ui/Common.kt languageName, res/xml/locales_config.xml, res/values/strings.xml의 language_korean translatable=false 한국어 추가만. 기존 시스템·영어·저장 방식 유지. 휴대폰·TV 기존 선택창 재사용.
- W2 같은 res/values-ko/strings.xml 신규 단독. 기본 strings.xml 첫 cancel부터 accessibility_label까지 전부(접속·설정·권한·공유·페어링·종료·알림, 복수형 other 필수), accessibility_summary, accessibility_description, language_system, settings_language, safety_* 및 problem_* 전체, notice_android_no_input 포함. translatable=false 제외. 한국어 간결체, 기본 포맷 자리표시자 및 의미·보안 경고 보존. 제어 코드와 페어링 코드·안전 코드 구분. Rete 제품명은 기본과 같은 키에만. 새 권한·우회 안내 추가 금지.
- W3 ios/Shared/L10n.swift 단독. L.localized(_ key:String, preferredLanguages:[String])->String 추가. 첫 언어 태그의 정확한 기본 언어가 ko인 경우(대소문자·하이픈·밑줄 지역 포함) L.koTable 우선, 없으면 enTable, 미등록 키는 원래 키. L.t는 Locale.preferredLanguages와 새 함수 사용, 기존 가변 포맷 보존. 사용자 기본값 수정·언어 강제 없음. 영어 테이블 그대로.
- W4 ios/Shared/Korean.swift 신규 단독. extension L { static let koTable:[String:String] = [...] }. enTable 처음 cancel부터 share_ext_text까지 전부와 share_*·problem_*·notice_android_no_input 전부 한국어 번역. iOS 화면 공유는 시청 전용·시스템 방송, 제어기 역할과 구분. 포맷 기호와 순서·보안 경고·제어 코드/페어링 코드/안전 코드 구분. 브랜드별 빌드에서 제품명 하드코딩 없이 '앱' 등 자연스러운 표현. 다른 키 및 언어는 기존 영어 유지.
- W5 android/app/src/test/java/app/rete/android/ui/MessagesTest.kt 단독 추가 테스트. AppLanguage.of와 설정 태그·선택 확인, values-ko/strings.xml 기존 helper로 핵심 연결·시청 전용·중단·권한·경고 키, 모든 한국어 값 비어있지 않음, 영어 원본과 포맷·복수형 일치 검증. 기존 가드 완화 금지.
- W6 ios/Tests/KoreanTests.swift 단독 XCTest. W3/W4 계약·ko-KR/ko_KR/영어/빈 목록/다른 언어 우선/없는 키, 핵심 키 및 포맷 순서·한글 확인. 사용자 설정 수정 금지.
메인 검증은 Android 리소스·Kotlin enum, Swift 언어 선택 및 포맷 실행, 하네스 전체 검사. 네이티브 앱 검증은 SDK와 시뮬레이터 조건 명시. OS별 화면·실기기·전체 메뉴 번역은 별도다.

## 검토 반영
- W2 notification_* 전체 포함. W5 load() 보완 또는 XML 별도 확인으로 한국어 복수형 other 필수 및 영문 other와 포맷 일치 검증. 한국어 one 강제 금지.
