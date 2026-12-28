# PRD-176 · 기기별 모니터 배치 저장 중 변경 보호와 부분 복원 안내 (#86 #127 #73)
저장 도중 기기 화면이나 분리 창·배율이 바뀌면 서로 다른 시점의 상태를 저장하지 않는다. 재연결·수동 복원 시 빠진 화면이나 송출 제한으로 일부 창을 복원할 수 없으면 안내한다. 기존 중계·기기별 로컬 키, 주 화면 한 개 확보, 브라우저 수동 분리, 상대 물리·가상 화면 구성, 권한·네트워크·입력 보존.
- W1 client/src/lib/session.ts 단독. saveMonitorLayout 캡처 전후 동일 sid, 선택 화면 이름(wanted 첫 항목), allDisplays·scaleMode·zoom, maxStreams, 순서 포함 디스플레이 구성(이름·기본·크기·위치), opening 없음, 같은 이름별 동일 popout 객체 및 닫히지 않음 확인. 다르면 failed, 이전 저장값 유지. 기존 revision·disposed·live 검사 유지. restoreMonitorLayout에서 저장 선택이 사라지거나 저장 창이 누락되면 monitorLayoutWarning=true. 기존 안전한 폴백 유지. setShown에서 사라진 화면의 열리는 중인 창이나 maxStreams<2인 열리는 중인 창도 닫기(빈 목록 일시 상태의 기존 동작 및 앱 전용 경로 보존). 늦은 onReady가 새 opening을 지우거나 닫힌 창을 붙이지 않도록 객체 일치 검사. 새 의존성 추가 금지.
- W2 client/src/lib/monitor-layout.ts 단독. 브라우저 작업영역·창 좌표에 NaN/Infinity·누락·비양수 크기가 있으면 저장 null, 적용 false 또는 해당 잘못된 후보만 무시. 잘못된 값으로 moveTo/resizeTo 호출 금지. 음수 화면 원점·폴백·혼합 DPI·기존 저장 형식 보존. 네이티브 API 및 권한 변경 금지.
- W3 client/src/locales/{ko,en}.ts 단독. session.layoutSave, layoutRestore, layoutReset, layoutSaved, layoutPartial, layoutFailed, layoutResetDone, layoutResetFailed, layoutWarning(모두 session. 접두) 양 언어. 경고는 화면 구성·동시 표시 한도·창 위치 사유로 일부 복원이 어려울 수 있음을 안내. session.switchDisplay~popoutClosedHint 범위 기존 누락 한국어 채움. 동일 매개변수.
- W4 client/src/components/SessionView.tsx 단독. 배치 메뉴와 저장·초기화·경고 하드코딩 한글을 W3 키 t()로 교체. 반복 복원도 부분 복원임을 확인할 수 있도록 monitorLayoutWarning인 동안 기존 메뉴 안에 안내 표시. 기존 토스트·포커스·클릭·접근성 유지.
- W5 client/tests/monitor-layout.test.ts 단독. 기존 VM 세션 픽스처로 W1 비동기 저장 시 동일 이름 새 창 교체·선택/배율/화면/세션 변경·진행 중 열기·기존값 유지·미변경 성공, 폴백 경고, 열리는 창 제거와 늦은 ready 회귀. 기존 테스트 보존.
- W6 client/tests/monitor-geometry.test.ts 신규와 client/tests/i18n.test.ts 단독. W2 비정상 브라우저 화면·창·심사된 보조 화면 목록의 정상 후보와 음수 원점, 이동 호출 여부 및 W3 한영 키 회귀. 합성 환경만.
메인은 타입·클라이언트 전체·웹 및 데스크톱 프론트 빌드와 합성 검증 수행. 실제 혼합 DPI 다중 모니터 실측 별도.

## 검토 반영
- W1·W5 브라우저 최초 유효 화면 목록에서 저장 선택이 없으면 경고. 웹 팝업은 수동만. 데스크톱은 기존 자동 복원 유지. 같은 세션의 일시적 네트워크 재연결은 사용자가 저장 후 변경한 현재 창을 덮어쓰지 않도록 디스크 배치를 다시 강제하지 않는다. 아직 최초 복원이 끝나지 않았으면 기존 pending 보존.
- 연결 종료/재시도에서 배치 revision 무효화 및 대기 중인 일반 화면 분리 정리. 늦은 onReady와 위치 적용은 동일 연결·live·sid·창 유효성을 확인한다. 앱 창 및 확장 화면 경로 불변. W5 VM sid는 명시한다.
- W1·W5 setShown은 기존 창과 열리는 창 총합을 min(maxStreams, MAX_STREAMS)-1 이내로 유지한다. 이미 열린 창 우선, 3→2 등 축소 시 초과 창 정리 및 경고. 임시 빈 목록과 주 화면 1개 확보 회귀 유지.

## 통합 검토 보완
- 복원 시 닫힘 감지 전 Map에 남은 닫힌 분리 창은 제거 후 재개방한다. 실패 시 경고한다.
- 데스크톱 최초 자동 복원에서 저장 창의 ready 전에 연결이 끊기면 다음 연결의 정상 화면 목록과 sid가 모두 준비된 뒤 1회 복원 재예약. 수동 복원/열기와 완료된 최초 복원·초기화는 자동 재예약하지 않는다. 이전 연결 창 콜백은 무시한다.
- 중단한 자동 복원 재시도 시 저장 선택이 사라진 경우도 경고한다. all=true에서 동시 화면 한도가 낮아도 기존 주 화면을 확보한 상태로 대기 중이던 분리 창을 복원할 수 있어야 한다. 예) A·B·C 화면과 한도 2, A 선택, C 분리라면 재시도 후 A와 C를 표시한다. 사용자 선택·배율·기존 열린 창 보존.
- 재예약은 최초 자동 열기에서만 한 번. 재시도 중 또 끊기면 재예약 없이 경고. 저장한 A가 사라져 C가 기본이 된 경우에도 B를 주 화면으로 선택하고 C 분리 가능해야 한다. 일시적으로 빈 목록에서 저장 창 ready가 도착하면 닫고 경고하며 주 화면은 다음 유효 목록에 맞춘다.
- 한도 축소 전 기존 창과 대기 창의 closed 또는 win.closed 여부를 먼저 확인하여 닫힌 창이 정상 창의 자리를 차지하지 않게 한다.
