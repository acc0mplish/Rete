# PRD-228 · 지연 후 보고 근거 대조와 수신 간격

#59 #72 지연 후 첫 수신과 연속 두 번째 수신의 간격을 관리자 그룹 화면에서 확인하고 저장 중 사라지거나 변경된 근거를 정상 수락으로 표시하지 않는다. 실제 장애 종료·통지·작업 재실행이나 개인 모드 변경 금지.

- W1 integration/management/registry/report-recovery.mjs 단독. W2 검증기를 current에서 일치한 행에 적용, 근거가 없거나 이전 결속·정지·장애 세대와 불일치하면 기존 동작 보존. UPSERT 시 해당 문장의 total_changes 증가량 1과 requireReportWrite, binding으로 저장한 8열을 재조회해 기대값과 정확히 일치해야 함. 불일치 fail(503,'unavailable'), 원래 SQL 오류 보존. 트랜잭션 생성 금지. 신규 근거를 reportRecovery.write의 반환 콜백으로 재확인 가능하게 한다. 기존 remove 동작 보존.
- W2 integration/management/registry/recovery-evidence.mjs 신규, registry.mjs 단독. export function assertRecoveryEvidence(evidence,receivedAt) 일치한 행의 {previousAt,firstAt,confirmedAt} 검증. UTC ISO 밀리초 정규형만. 이전·첫·확인이 모두 null이면 초기 기록. 나머지 firstAt-previousAt > 180000, 미확정이면 firstAt===receivedAt, 확정이면 firstAt<=confirmedAt<=receivedAt 및 confirmedAt-firstAt<=180000. 위반 fail(503,'unavailable'). registry.report에서 W1 반환 콜백을 후속 reportWatches와 firstReceipt 쓰기까지 끝난 뒤 커밋 직전에 선택 호출. 기존 응답·권한 보존.
- W3 integration/management/report-recovery.test.mjs 단독. 기존 fixture로 저장 직후 삭제·시각 변조·부수 쓰기, 뒤따르는 first_receipt 트리거가 근거 삭제 시 보고 전체 롤백, 재시작과 정상 재시도, 기존 손상 시 false confirmed 차단 검증.
- W4 client/src/components/management/GroupRecoveries.tsx와 recoveryInterval.ts 신규 단독. export function recoveryInterval(from:string,to:string):string, 서버 시각 차를 밀리초까지 정확히 한국어 초 단위로 표시(180001→180.001초, 1000→1초, 0→0초, 역전·잘못된 시각은 미확인). 그룹별 행 dl에 ‘지연 전부터 첫 수신까지’ data-testid group-recovery-gap, 확정만 ‘첫 수신부터 두 번째까지’ data-testid group-recovery-interval. 기존 원시 시각·KLIC·권한·안내 유지.
- W5 client/tests/management/recoveryInterval.test.ts 신규. 차이·경계·역전·잘못된 시각, 실제 GroupRecoveriesResults Vite SSR에서 관찰·확정·장애/빈 화면 표시 검증.
- W6 integration/management/README.md 단독. 보고 간격과 근거 쓰기·재확인 범위, 실패 시 대조, 연속 수신과 원인 해소의 차이 명시.
- 메인 임시 OIDC와 mTLS에서 저장 오류 503과 동일 순번 재시도, 320px 간격·정지·장애 구분 확인. 중앙 경보와 실제 장애 종료는 미검증.

적대 검토 반영 · W2 reportRecovery.write 호출을 fieldReturn.beforeReport와 receivedAt 결정 직후, updateReport보다 앞에 둔다. 최초 쓰기 전 기존 근거를 읽어 다음 근거를 저장한 뒤 모든 쓰기가 끝난 시점에 반환 콜백을 실행한다. W3 installation AFTER UPDATE 트리거가 report_recovery를 삭제하는 경우를 추가해 커밋 직전 검증을 독립적으로 입증한다. first_receipt의 기존 단일 쓰기 검사도 유지한다.
