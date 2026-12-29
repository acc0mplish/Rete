# PRD-327 전체 퇴역 목록에서 회수 대기 찾기 (#58 #71)
현재는 페이지마다 20대씩 확인해야 한다. 조직 관리자 GET /retired?recovery=1&recoveryState=pending|confirmed|unknown 필터 추가. 필터 적용은 검색·사업장·세대·날짜 적용 후, 페이지 분할 전. recovery=1 없이는 허용하지 않는다. recoveryState 미지정 시 기존 동작과 페이지별 검증 그대로. 필터 지정 시 최상위 recoveryState에 동일 문자열 반환, 각 행 기존 recoveryAtRetirement 일치. 일치 결과 전체 기준 total과 20행 단위 cursor. 상태와 집합 커서 결속, 권한·감사 및 불일치 차단 유지. 원문 노출·추가 쓰기 금지.
B1 implement-xhigh는 integration/management/registry/retired.mjs만. 명시한 상태 필터의 엄격한 검증, 전체 범위에서 기존 검증 reader로 필터링한 행만 반환. 신규 필터에서 조회 결과 상태 캐시 재사용. 미지정 조회 비용 증가 금지.
B2 core-xhigh는 integration/management/retired-recovery-filter.test.mjs 신규만. 실제 createRegistry와 SQLite 임시 fixture 21대 이상, 대기와 미확인 구분 및 확인·0건, 권한, 기존 필터 교집합, 커서 혼용 거부, 다른 페이지의 회수 근거 불일치면 필터 조회 거부 및 실패 감사 미기록을 검증한다. B2 assertion RED 뒤 B1.
