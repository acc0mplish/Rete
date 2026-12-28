# PRD-154 · 제한망 중계 자가 점검 (#80)

조직 또는 개인 사용자가 주소 추가·편집 중 사설망에서 중계에 도달하지 못하는 이유를 좁힌다. 설정 폼에서 접힌 점검을 열고 **직접 관찰한 증상** 하나를 선택한다. 자동 진단으로 오인하지 않도록 관측 주체와 다음 확인 위치를 상시 명시한다. 기존 실패 진단과 저장, 신뢰·지문 처리, 개인 모드 보존.

- 브라우저에서는 웹 콘솔 서버가, 데스크톱에서는 현재 기기가 중계 연결 주체다. 관리 HTTPS와 중계 UDP/QUIC, 기기 간 직접 경로는 별개다. 유효 주소의 포트 번호만 표시한다. 443도 TCP 자동 우회 없음. 잘못된 주소에는 주소 수정 안내만 표시한다.
- 선택 항목은 미확인, 사설망 앱 미설치/중지, 로그아웃, 이름 조회 실패, 응답 지연, 중계 신뢰 실패, 직접 연결 실패다. Tailscale 사용 시에 한해 앱·계정·경로를 점검하며 설치나 로그인을 요구하지 않는다. 지연만으로 UDP 차단이나 특정 경로를 단정하지 않는다. 신뢰 실패는 관리자와 별도 경로 대조, 무시 금지. 직접 경로 실패와 중계 실패를 구분한다.
- 외부 조회, 저장, CLI, 로그, 원문 주소·계정·기기 노출, 자동 설정·연결·TCP 전환 없음. 주소 변경·접기·폼 종료 시 선택 초기화. #79 자동 목록 조회·선택은 #56 선행 조건으로 제외. 실제 제한망 실험과 TCP 승인 별도.

## 병렬 소유권 (client/ 기준)
- W1 src/lib/private-relay.ts 단독. export const symptoms = ["unknown","offline","signedOut","dns","timeout","trust","direct"] as const, export type Symptom, export function symptomFrom(value:string): Symptom (allowlist, fallback unknown), export function relayPort(address:string): number|null (validServer from ./server-config.ts, trim, 끝 포트 숫자). 순수 함수.
- W2 src/components/PrivateRelayCheck.tsx 단독. named export PrivateRelayCheck({address,lang,web}: {address:string;lang:ModuleLang;web:boolean}). W1 사용. details.private-relay-check > summary, 선택 label과 native select, aria-live polite 안내. 저장 폼 submit 금지. 선택 초기화, 포트는 번역 port 뒤 숫자. ./privateRelayCheck.css import.
- W3 src/locales/en.ts, W4 src/locales/ko.ts 각각 moduleText용 privateRelay. 접두사 뒤 summary, invalid, web, desktop, port, paths, symptom, option.각Symptom, advice.각Symptom 키만 추가. web/desktop에 연결 주체, paths에 경로 분리 및 443, symptom에 수동 선택 명시. 짧고 구체적으로.
- W5 tests/private-relay.test.ts W1 경계·허용목록 node:test.
- W6 tests/private-relay-view.test.ts Vite SSR 기존 relay-diagnostics-view 패턴, 양 언어·웹/데스크톱·유효/무효·민감 호스트 비노출·선택지·초기값·포트 검증.
- D1 src/components/SettingsView.tsx ServerForm address hint 바깥 바로 뒤 컴포넌트 배치.
- D2 src/components/privateRelayCheck.css 단독. 기존 KLIC 계층 토큰, 320px·키보드.
- 메인 검증은 타입, 단위, 합성 브라우저 상호작용, 독립 검토 2건, 하네스 통합.

## 검토 반영 (우선)
- 웹은 설정 변경 API가 없다. ServerPage 목록에서 web일 때 각 RelayDiagnostics 바로 뒤 읽기 전용 점검을 제공한다. 데스크톱은 ServerForm 주소 힌트 영역 다음. 메인이 실제 웹 ServerPage를 합성 데이터로 검증한다.
- relayPort는 기존 validServer 외에 점검 전용으로 일반 ASCII DNS 레이블(끝 점 허용), 정규 십진 IPv4, 대괄호 IPv6만 허용한다. IPv6는 금지문자 거른 뒤 URL 파싱 가능. 사용자 정보·경로·잘못된 IPv6·범위 밖 IPv4는 null. 기존 저장 검증 유지. invalid 문구는 주소 형식 확인을 권하고 저장 불가로 단정하지 않는다. W5, W6 해당 회귀 포함.
- privateRelay.option.unknown 등 정확한 camelCase. 접기와 주소 변경 시 선택 unknown 복귀, 다시 열면 초기값. 유효하지 않으면 summary와 invalid만 제공.
