# PRD-295 일괄 재대조 결과와 변경 이유 (#71 #72)
운영자가 선택한 기기를 재대조하면 무엇이 바뀌어 재시도가 보류됐는지 알 수 있어야 한다. 기존 보고 확인 조회에서만 계산한다. 작업 실행·자동 재선택·새 API·개인 모드 변경 금지. 수집 장애나 최신 보고 수신을 기기 복구·원격 작업 성공으로 해석하지 않는다.
- W1 client/src/components/management/batchRecheck.ts 단독. RecheckRow에 readonly beforeStatus, afterStatus (FollowUpRow["status"]), fields:readonly RecheckField[] 필수. export type RecheckField는 "state"|"finishedAt"|"sequence"|"status"|"lastReportAt"|"lastSequence". 해당 순서로 달라진 키만. changed는 fields.length>0. 기존 비교 조건과 선택 순서 보존. 두 page의 followUpCounts 확인하여 선택 외 순서 불일치·누락·중복도 null 반환. 잘못된 대조로 재시도 금지. 원본 불변.
- W2 같은 폴더 BatchRecheck.tsx 단독. 기존 결과 role=status 안에 data-testid=batch-recheck-summary로 '선택 N대 · 근거 변경 N대 · 근거 동일 N대' 및 변경 기기가 있으면 '선택 묶음 재시도 보류' 문구. 각 li에 data-testid=batch-recheck-item. 기존 ID·근거 동일/변경 유지. statusLabels로 '이전 {라벨} → 현재 {라벨}' 표시. fields 있을 때 '변경 항목'과 항목명 '원작업 상태', '원작업 종료 시각', '원작업 보고 순번', '현재 보고 상태', '최근 보고 시각', '최근 보고 순번' 순으로 변경된 항목만. 현재 outage면 '사업장 수집 경로 먼저 확인'. 성공·복구 단정 금지. 기존 인증·조회·선택 동작 보존. 개인정보·원시 상태 노출 금지.
- W3 client/tests/management/batchRecheck.test.ts만. 기존 deepEqual 새 계약으로 강화. 6개 단일 차이·복합·순서·동일·입력 불변·선택 외 잘못된 정렬/누락/중복 거부. 기존 검사 보존.
- W4 client/tests/management/recheckEvidence.test.ts 신규만. Vite SSR 방식 RecheckBar 렌더. 변경/동일 혼합·수집 장애·미보고 및 20대 합계, 결과 없음, 항목명·원시 상태값 비노출. 신규 제품 export 런타임 import 금지.
- W5 client/src/components/management/batchRecheck.css만. 기존 KLIC 토큰만 사용하고 .rm-batch-recheck [data-testid="batch-recheck-results"] 하위에서 목록 항목 구분과 줄바꿈, 좁은 화면 320px 대응. 기존 버튼과 색상·전역 규칙 유지.
- W6 integration/management/README.md만. 일괄 후속 재대조 결과와 6개 변경 근거 및 묶음 재시도 보류, 보고 수신과 실제 작업 결과 구분을 기존 관련 위치에 간단히 기록.
W3·4 fixture 전용 선행. 메인 제품 해시 확인 및 assertion RED 후 나머지 병렬. Chrome 320px 합성 OIDC에서 수집 장애·늦은 보고 변경·재대조 선택 초기화 및 추가 쓰기 없음 확인. 실제 배포·중계 장애 통지 범위 제외.
