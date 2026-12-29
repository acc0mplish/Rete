# PRD-312 보고 점유 기한 이중 확인 (#59 #71)
A1 coder-medium은 watch-once.test.mjs만. 기존 fixture와 t.mock.method 기반 Date.now 및 performance.now 제어. 시작 직전 시각 역행, sending 기록 중 타이머 콜백 없이 단조 시간만 기한 도달, 전송 후 단조 시간 초과 때 후속 단계가 실행되지 않고 열린 기록은 닫히는지 확인. 실제 대기 금지. Error 메시지 Report lease expired. 메인 RED 후 A2.
A2 implement-med는 watch-once.mjs만. claim 응답 수신 직후 단조 시간 기준점을 두고 남은 기한(최대 60초)과 비교. 기존 모든 검사에서 직전 관측보다 벽시계 역행, 절대 만료 또는 단조 경과 기한 도달 시 거부. 기존 취소와 복구 기록 보존, 전송 취소를 서버의 미실행으로 단정 금지.
