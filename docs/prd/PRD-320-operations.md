# PRD-320 등록 세대 교체 중 이전 요청 차단 실증 (#58 #59 #57 #71)
기존 순차 재시작 검증을 보완한다. 임시 SQLite 한 곳을 동시에 연 이전·현재 등록부로 기기 교체와 코드 폐기 뒤의 동작을 검증한다. 생성한 합성 데이터만, 원문·키·코드 출력 및 외부 접속 금지. 테스트 전용. 제품 결함은 메인에 보고하며 거부 조건 완화 금지.
A1 coder-medium은 integration/management/watch-generation-turnover.test.mjs 신규만. 기존 watch-restart-evidence 참고. leased·started 각각에서 세대 교체 또는 퇴역 후 재편입. 기존 핸들 유지. 이전 인증·보고·점유·시작 거부, 새 기기가 이전 시작 명령을 넘겨받지 않음, 새 작업과 첫 순번 정상, 지연 이전 세대 보고가 새 상태를 바꾸지 않음.
A2 implement-med는 integration/management/batch-watch-turnover.test.mjs 신규만. 두 기기 일괄 보고 확인 중 한 곳만 세대 교체, 다른 곳 유지. 두 등록부 동시 유지. 이전 기기 보고·시작 거부와 변경 안 된 기기의 원작업 정상 완료, 교체된 새 설치본 이전 작업 없음, 재개방 뒤에도 격리 확인. 가능한 공개 API와 고정 시각 사용.
A3 implement-xhigh는 integration/management/enrollment-code.test.mjs만. 기존 fixture로 동시에 열린 두 등록부에서 같은 기기별 코드 한 번 소비 후 다른 핸들 재사용 차단 및 재시작 유지. 별도 시험에서 한 핸들 승인 철회 후 다른 핸들로 기존 코드 소비 거부, 상태 복원으로 부활하지 않음. 소비 감사 횟수, 설치본 생성 없음 대조. 기존 시험 보존.
실제 운영 편입·원격 작업 전체 성공으로 판단하지 않는다.
