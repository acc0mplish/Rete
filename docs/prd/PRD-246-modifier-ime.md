# PRD-246 한영·한자 키와 수정자 매핑 (#144 #73)

일반 데스크톱은 호스트의 물리 Lang1·Lang2 키를 유지한다. 앱 스트리밍은 로컬 IME에서 확정한 텍스트만 보낸다. 한자 키가 ControlRight와 함께 보고될 때 swap이 MetaRight를 잘못 보내는 문제를 방지한다. UI·기기 저장·모듈 판정·프로토콜·호스트 키맵·개인 모드 변경 없음. 실제 운영체제 조합 및 후보 선택은 #73에서 별도 검증한다.

- W1 단독 client/src/lib/input.ts. 데스크톱 키 처리에서 명시적 HangulMode(AltRight), HanjaMode(ControlRight)를 Lang1, Lang2로 보내고 해당 물리 코드로 돌아온 repeat·keyup은 최초 전송과 짝을 맞춘다. 정상 Ctrl·Alt와 기존 물리 Lang 키 보존. 해제·포커스 소실·재진입 뒤 오래된 치환 금지. 앱은 LocalIme 우선. 불명확한 신호로 추정 금지.
- W2 단독 client/src/lib/local-ime.ts. 로컬 IME의 handles에서 명시적 HangulMode·HanjaMode 및 Lang1·Lang2를 modifier 검사 전에 처리한다. 이벤트 기본 동작 보존.
- W3 단독 client/tests/input.test.ts. 기존 가짜 화면으로 데스크톱 세 모드·한자/한영 별칭·repeat·다른 key 이름의 keyup·조합 중 모드 변경·releaseAll 후 일반 오른쪽 키·기존 Lang1/2 회귀 검증.
- W4 단독 client/tests/local-ime-korean.test.ts. LocalIme 직접 테스트. 앱 한영·한자 전환 기본 동작·한글 확정 1회·취소·일반 단축키 보존. 최소 DOM 대역.
- 메인 검수. 타입 검사, 입력·저장·모듈 테스트, Chrome 합성 세션의 모드 변경과 한글 키 송신 이벤트를 확인한다. 실제 기기 입력 내용 수집 금지.

## 사전 검토 반영
- W1·W3 앱 로컬 전환키가 같은 code의 일반 modifier 이름으로 repeat·keyup 되어도 기본 동작 보존, 원격 전송 금지. 새 일반 키 누름에는 영향 없어야 한다. W2는 local-ime.ts에서 export function isKoreanImeKey(e: KeyboardEvent): boolean 제공, W1에서 사용 가능.
- W1·W3 데스크톱 releaseAll/reset 뒤에 늦게 온 별칭 keyup이 다른 Ctrl·Meta·Alt 해제로 전송되지 않게 한다. 기존 무관한 일반 키 해제 정책 유지. 동일 code의 새 비반복 누름은 새 수명으로 본다.
