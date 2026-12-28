# PRD-179 · Rete 미디어 경로와 Tailscale 관측 구분

#79 #80 · 웹과 데스크톱에서 Rete 자체 미디어 경로와 사용자가 Tailscale에서 별도로 확인한 경로를 구분한다. 기존 제한망 점검의 미설치·로그아웃·이름 조회 실패·응답 지연·신뢰 실패 안내를 유지한다.

- W1 client/src/lib/private-relay.ts · 기존 symptoms 끝에 udpBlocked 추가. export const overlayPaths = ["unknown","direct","peerRelay","derp"] as const, export type OverlayPath, export function overlayPathFrom(value:string):OverlayPath. 정확한 키만 허용, 기본 unknown.
- W2 client/src/components/PrivateRelayCheck.tsx · 유효 주소일 때 기존 증상 안내 아래 두 번째 명시적 label과 select 추가. privateRelay.overlayLabel, privateRelay.overlayOption.KEY, privateRelay.overlayAdvice.KEY, privateRelay.overlayBoundary 사용. 조언은 aria-live polite, 기본 unknown. 접기·주소 변경·웹과 데스크톱 전환 시 두 선택 초기화. 기존 CSS와 네이티브 컨트롤 사용. 무효 주소일 때 기존처럼 안내만.
- W3 client/src/components/Route.tsx · RouteIndicator의 열린 팝오버에 실제 direct 값으로 privateRelay.mediaDirect 또는 privateRelay.mediaRelayed를 moduleText 및 useLang으로 표시한다. route-note 기존 스타일. 다음 문구 privateRelay.overlayBoundary도 표시한다. relayOnly·통계 없음·분리 창 포함. 기존 선택 정책·시간·상태 보존.
- W4 en.ts, W5 ko.ts 각각 moduleStrings 번역. privateRelay. 뒤 option.udpBlocked 및 advice.udpBlocked는 사용자가 UDP 차단을 확인한 경우만 해당하며 관리자에게 해당 포트 허용 확인, TCP 자동 우회 없음. overlayLabel은 사용자가 직접 확인한 Tailscale 경로, overlayOption.과 overlayAdvice. 뒤 unknown/direct/peerRelay/derp 각 네 개. unknown은 자동 판별 안 함. direct는 Tailscale 직결, peerRelay는 네트워크 내 다른 기기 경유, derp는 DERP 경유. overlayBoundary는 Tailscale 직결·Peer Relay·DERP가 Rete 경로와 독립적이고 기기 표시가 서비스나 제어 권한의 증거가 아님을 명시. mediaDirect 및 mediaRelayed는 현재 Rete 미디어 직결/중계. 짧고 쉬운 한영 문구.
- W6 client/tests/private-relay.test.ts와 private-relay-view.test.ts · 두 허용목록, 선택지와 기본값, 웹/데스크톱, 두 언어, UDP 차단과 지연 구별, 무효 주소와 호스트 비노출.
- 메인 검증은 합성 Chrome, 한영·타입·빌드, 독립 검토 2건. 외부 조회, 목록·계정·주소 수집, 저장, 자동 로그인·연결·TCP 전환 없음. #56 선행 기기 조회, 실망 시험 및 전송 변경은 제외.
