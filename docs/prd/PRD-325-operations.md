# PRD-325 보고 제어 영향 안내와 응답 대조 (#58 #59 #73)
조직 기기 상세의 관리 보고 정지·재개 전 대기 작업과 현장 회수에 미치는 영향 안내. 응답이 현재 대상·요청과 다르면 자동 재전송하지 않고 미확인 처리. 실제 세션 종료를 보증하지 않는다.
B1 core-xhigh는 client/src/components/management/reportControlReceipt.ts만. export function matchesReportControlReceipt(before:ReportControl, after:ReportControl, actorId:string):boolean. 기존 validReportControl 재사용. 같은 ID·세대, 정지 상태 반전, revision 변경, 최신 이벤트가 요청 동작과 actorId 일치, 나머지도 이전 events 첫 19건과 각 필드 정확히 일치할 때만 true. 이동 후 이전 이벤트 0건 허용.
B2 sol-implement-5는 ReportControlPanel.tsx, ManagementShell.tsx, reportControl.css만. actorId={account.principal.id} 전달. 확인 전부터 data-testid="control-impact" 영역에 정지 시 대기 중인 보고 확인 중단·보고 수락 및 새 점유 거부, 재개 시 기존 작업 자동 재시도 없음·현장 회수 기록 별도 확인 안내. 원격 접속 차단과 구분. 기존 role=status 질문 및 버튼 유지. 응답 ok여도 matchesReportControlReceipt 불일치면 기존 미확인 상태, 수동 재조회만. 401/403 처리 유지. KLIC 계층 및 320px.
B3 sol-implement-6는 client/tests/management/reportControlReceipt.test.ts 신규 및 reportControl.test.ts만. helper 정상·오류·이력 20개 경계와 이동, 기존 SSR actorId 추가와 양방향 control-impact 의미 확인. 기존 검사 약화 금지.
메인 임시 Chrome에서 취소·불일치·수동 조회·정상 동작 대조.
