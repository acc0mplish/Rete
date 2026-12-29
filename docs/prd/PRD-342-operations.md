# PRD-342 · Linux 화면 캡처 경로와 권한 변경 대조

#59 #60 #69 #73 · 한국어 조직 관리 화면에서 실제로 보고된 X11, Wayland 포털, Wayland wlroots 경로를 구분한다. 권한 거절, 승인 대기, 미확인을 사용자에게 구분해 전달한다. 개인 모드와 기존 KLIC 계층·클래스는 유지한다.

## 수용 조건

- Linux preflight의 선택 필드 capturePath는 session=x11에 x11, session=wayland에 portal 또는 wlr만 허용한다. 명시한 경로 중 approval-required는 portal에서만 가능하다. 이전 보고 형식은 그대로 허용한다. 다른 OS, 잘못된 조합과 여분의 키를 거부한다. 선택 필드는 생략할 수 있으나 null 또는 명시적 undefined는 거부한다.
- 상세 점검 및 최근 이력에 ‘화면 캡처 경로’를 표시한다. 표기는 각각 ‘X11’, ‘Wayland 포털’, ‘Wayland wlroots’, 누락 시 ‘미확인’이다. 세션만 보고 경로를 추측하지 않는다. wlr의 차단 상태에는 포털 재승인이 해결책이라고 안내하지 않는다. 현재 및 이전 보고의 차이와 무인 접속 단정 금지 안내를 유지한다. 중계 진단과 분리한다.
- 검증된 레코드 복사, 최신 이력의 동일성 대조와 일괄 점검 조회가 이 필드를 보존한다. 경로만 바뀌거나 누락된 경우도 차이로 표시하고 재확인을 권한다. 동일 순번의 값이 다르면 비교하지 않는다.
- 320px 및 200% 확대, 기기 교체, 권한 차단→복원→보고 누락, 경로 단독 변경, 과거 형식, 다른 OS, 미등록 경로를 확인한다. Linux 실측은 PRD-341과 함께 관리 API·브라우저에서 교차 확인한다. 실제 접속·현장 권한 변경을 관리 화면에서 수행하지 않는다.

## 파일 소유권

- B1은 client/src/components/management/contracts.ts, preflightCompare.ts, linuxCapturePath.ts와 client/management/bulkPreflight.ts만 수정한다. 공통 표시와 엄격한 유효성 검사, 복사, 변경 비교를 맡는다. linuxCapturePath.ts에서 linuxCaptureLabel(path: "x11" | "wlr" | "portal" | undefined): string을 내보낸다.
- B2는 PlatformChecks.tsx, PreflightCompare.tsx만 수정한다. 상세·차이 표시와 안내를 맡는다. 기존 스타일을 사용한다.
- B3은 client/management/linuxCapturePath.test.ts 단독으로 비교·유효성·일괄 점검·누락·동일 순번 충돌을 검증한다. 기존 공개 함수로 실패 단언을 먼저 작성한다.
- D2는 PreflightHistory.tsx 단독으로 최근 보고별 경로 표시를 맡는다. 기존 이력의 누락·표시 구분을 보존한다.
- 별도 화면 검증 담당은 client/tests/management/linuxCapturePathView.test.ts 하나에서 공개 컴포넌트로 표시, 기존 형식, 역사적 기록과 경로 변경을 검사한다. 새 파일은 각각 200줄 이내다.

## 독립 검토 반영

B1이 client/management/preflightHistory.ts도 소유한다. 이력이 없는 경우에도 현재 preflight에 명시한 경로와 세션·승인 조합, OS를 검증한 후 상세에 전달한다. 경로가 없는 기존 응답의 호환성은 보존한다. B3은 이력이 생략된 경우의 비정상 경로 거부도 시험한다.
