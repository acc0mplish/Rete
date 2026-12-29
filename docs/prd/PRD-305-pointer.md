# PRD-305 재접속 뒤 화면 경계의 포인터 대상 (#86 #73)
수평·수직으로 맞붙은 캔버스에서 경계 좌표가 먼저 나열된 화면으로 새는 문제를 해결한다. 실제 모니터 설정 변경 금지.
- C1 client/tests/screens.test.ts만. 가로·세로 혼합 해상도와 음수 원점, 1.25/2배 환산 및 스트림 순서 반전, 공유 경계·모서리, 숨겨진 0 크기와 1 CSS px 미만 직사각형, 유효 화면 없음, 비정상 입력과 기존 바깥 최근접 동작 검증. 기존 placeDisplays, layoutTiles, hitTest 사용.
- C2 client/src/lib/screens.ts hitTest만. 유한 좌표와 유효한 양수 크기 및 유한 경계만 고려. 먼저 좌상단 포함 우하단 제외 사각형을 찾고 없을 때만 기존 최근접·동률 규칙 유지. 원본 index 및 실제 양수 분수 크기로 0..1 정규화. 유효 화면 없거나 좌표 비정상은 null. 기존 호출 규약 보존.
C1 assertion RED 후 C2. 실제 다중 모니터 재접속 실측은 별개.
검토 반영. C1 추가 소유 client/tests/input.test.ts. 주입 Locate가 null이면 원점 이동·새 누름 금지, 누른 상태에서 무효화 시 해제만, 중간 드래그 재생 방지와 이후 새 정상 클릭 회복 테스트. C2 추가 소유 client/src/lib/session.ts와 input.ts. 메인·팝아웃 locate와 전달 타입은 null 허용, hit 없음에 (0,0) 합성 금지. RemoteInput의 절대 pos·재전송·windowDrag에서 null 처리. 기존 버튼 해제만 전달하고 새 누름·IME 위치 변경·이전 클릭 재생 방지. 상대 모드와 기존 정상 입력 보존. 원격 권한·프로토콜 변경 금지.
