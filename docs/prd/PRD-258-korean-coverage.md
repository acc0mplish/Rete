# PRD-258 클라이언트 한국어 전체 키 대조 (#73)

영문 기본 사전 854개 중 한국어에 없는 271개를 보완한다. 주소록·세션·개인 설정의 기존 번역과 모듈 전용 사전 유지. 앱 이름은 영문 원본의 브랜드를 공유한다. 런타임 영어 폴백 유지. 모바일·별도 조직 콘솔의 언어 지원이나 실물 OS 조합 시험을 완료로 판정하지 않는다.

## 병렬 분배

W1~4는 client/src/locales/ 아래 한 파일씩 소유한다. 각각 named export const로 객체 끝에 satisfies Partial<Record<MsgKey, Msg>> 적용, import type { Msg, MsgKey } from "../lib/i18n.ts". 원본 en.ts의 매개변수·개행·단축키·숫자·기능 제한과 안전 경고를 보존한다. 한국어 제품 용어는 기존 ko.ts 참고. 불필요한 영문 병기·한자 금지. 엔진이나 동작 수정 금지. 신규 키 목록은 메인이 고정한 누락 목록 기준, 기존 키 중복 금지.

- W1 koSession.ts 단독, koSession. apps, devices, session 네임스페이스 누락 63개. session.remoteFiles 함수는 n과 names 모두 사용한다.
- W2 koControls.ts 단독, koControls. annotation, mouse, scale, scroll, combo 누락 63개. annotation.pen은 '펜'.
- W3 koMedia.ts 단독, koMedia. camera, audio, sync, mic, terminal 누락 73개. terminal.exited 종료 코드 0과 미지정 구분.
- W4 koDisplay.ts 단독, koDisplay. virtual, extension, privacy, gamepad 누락 71개.
- W5 ko.ts 단독. 위 네 사전 명시 확장 및 app.title은 en["app.title"] 사용. 기본 ko 선언을 Record<MsgKey, Msg>로 강화. 기존 문구 및 koModuleStrings 유지. 부분 사전이라는 옛 설명 갱신.
- W6 client/tests/i18n.test.ts 단독. 기존 펜 영문 폴백 기대값을 '펜'으로 수정. 전체 키 집합 일치, 신규 4개 사전 중복 없음, 빈 번역 금지, 문자열 매개변수 동일성, 두 함수의 전달값, 오류·권한·복구 대표 키의 한영 대조. 기존 회귀 검사 유지.
- 메인에서 기존 583개 불변, 누락 0건, 타입·빌드·한국어와 영어로 Chrome 재시작 후 선택 유지 및 320px 확인. 외부 연결 및 운영 설정 변경 금지.
