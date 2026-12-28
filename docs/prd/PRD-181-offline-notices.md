# PRD-181 · 브랜드별 앱 정보와 오프라인 패키지 고지

#76 · 데스크톱 앱 정보에서 브랜드 이름이 길거나 화면이 좁아도 고지에 접근한다. 로컬 고지 응답이 멈추거나 실패하면 자동 재시도 없이 현재 화면에서 복구한다.

- W1 client/src/lib/notice-load.ts 단독. export async function loadNoticeText(signal: AbortSignal): Promise<string>. 현재 페이지의 ./rete-package-notices.html만 요청한다. mode same-origin, redirect error, cache no-store, credentials omit. 이미 취소된 요청은 시작하지 않는다. 헤더와 본문을 합쳐 10초가 지나면 내부 신호로 취소하며 외부 취소도 연동한다. 정상·오류 모두 타이머와 리스너 정리. 비정상 응답 거부. 주소·본문·오류 원문 표시나 저장 없음.
- W2 client/src/components/OfflineNotices.tsx 단독. W1 사용. 기존 비활성 template 파싱과 텍스트 출력 및 접근성 보존. 실패 시 한영 다시 시도 / Retry 버튼 type=button. 로딩 중 중복 차단, 접기·취소 뒤 늦은 응답 무시. details.offline-notices 적용, ./offlineNotices.css import.
- W3 client/src/components/offlineNotices.css 단독. 기존 KLIC 변수·앱 스타일로 about-head 내 긴 브랜드명과 고지 목록·긴 URL·라이선스 폭 처리, 키보드 초점, 좁은 창에서 읽기. 기존 .about-license 스크롤 유지. 다른 페이지 영향 금지.
- W4 client/tests/notice-load.test.ts 단독. node:test로 W1 검사. 합성 window.location.href와 fetch, 실제 네트워크 없이 HTTP 실패, 중단, 본문 대기 시간 초과, 요청 옵션과 정리 검증. 시간 가상화.
- W5 docs/building.md 단독. 현행 앱 정보 연결 누락으로 쓰인 오래된 문구 수정. 로컬 고지·재시도·인터넷 차단과 브랜드 확인 절차, 실제 설치와 프론트 구분.
- 메인에서 macOS full·controller 생성물 대조, Chrome 웹 및 합성 데스크톱 앱 정보 320px·브랜드명·오류 재시도·악성 마크업 외부 요청 차단 검증. 서명·공증·배포와 실제 OS 설치는 별도.
