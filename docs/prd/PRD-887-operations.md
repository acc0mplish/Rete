# PRD-887 · #40·52 에이전트에 함께 들어가는 상태와 진단 코드

## 범위와 검증

3648ecd7의 agent-macos 실행 파일 의존 목록을 각 파일별로 분류했다. 공용 진입점의 windows_readiness.rs와 공용 상태의 status/lock_on_end.rs가 core.ui-shell 전용으로 분류되어 패키징에 실패했다. 두 모듈의 실제 선언과 전처리 조건을 확인한다. 두 파일만 core.host의 host·agent와 core.ui-shell의 local에서 공유하며, window_size.rs나 같은 폴더의 새 화면 전용 파일이 유입되면 거부한다. 기존 산출물 검사기와 역할별 의존 표는 그대로 둔다.
