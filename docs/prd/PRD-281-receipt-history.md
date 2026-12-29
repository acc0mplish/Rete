# PRD-281 등록 세대 첫 수신 보존과 최근 보고 대조 (#58 #59)
관리자가 등록 세대별 첫 수신이 최근 보고 목록에서도 확인되는지 구분한다. 후속 보고 처리 중 기존 첫 수신 값이 바뀌면 성공으로 응답하지 않는다. 스키마·개인 모드·권한·응답 계약 유지.
- W1 integration/management/registry/first-receipt.mjs만. createFirstReceipt 반환 객체에 preserve(saved) 추가. 쓰기 전 현재 binding의 기존 행을 조회하고 검증용 무인자 함수를 반환한다. 동일 결속 행의 generation·sequence·received_at을 원래 BigInt 값 그대로 마지막에 다시 대조, 없음도 그대로여야 함. 변경 시 fail(503,'unavailable'). 누락된 과거 근거를 재생성하지 않는다.
- W2 integration/management/registry.mjs만. report에서 정상 인증·정지·순번 검사 직후 다른 쓰기 전에 saved.received_at !== null 인 경우에만 firstReceipt.preserve(saved) 결과를 캡처, preflight.verify 이후 성공 직전에 실행. 최초 수신 삽입은 기존 방식 유지.
- W3 integration/management/first-receipt.test.mjs만. 기존 fixture로 후속 보고 중 report_history INSERT 이후 첫 수신 삭제·순번 변경·시각 변경·세대 변경, 과거 행 누락 상태에서 임의 재생성 각각 503 전체 롤백과 트리거 제거 후 동일 순번 재시도·기존 값 보존 검증.
- W4 client/src/components/management/registrationEvidence.ts 및 RegistrationEvidence.tsx만. 기존 aligned 반환 전 recentReports 모든 행의 순번 양의 안전 정수·내림차순(건너뜀 허용), 첫 순번 이상, 유효 시각·첫 수신 이상 최신 이하, 첫 순번과 같으면 수신 시각까지 동일한지 검증. 모순이면 mismatch. 첫 행만 확인하는 기존 검사 유지. aligned에서만 KLIC 기존 필드 스타일로 '최근 보고 N건' 및 첫 순번 포함 시 '첫 수신 기록 포함', 아니면 '첫 수신 순번 없음' 표시(data-testid=registration-history-range). 미포함만으로 유실·복구 추정 금지.
- W5 client/tests/management/registrationEvidence.test.ts만. 첫 순번 시각 불일치·더 이른 행·중복·역순·시간 범위 밖·잘못된 시각 거부, 건너뜀·같은 시각·일부 목록 정상과 두 UI 문구, 대조 불가 및 갱신 중 범위 숨김 검증.
- W6 integration/management/README.md만. 첫 수신 보존, 누락 근거와 최근 보고 목록 구분, 503과 재시도 설명.
단계 A W3 W5 fixture 단독 후 메인 실패 확인 및 나머지 병렬 배정. 320px 합성 OIDC mTLS 세대 교체 및 후속 보고 이상 검증. 실 등록과 원격 작업 완료 판정은 별도.
