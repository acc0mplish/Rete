# PRD-260 미완료 일괄 확인과 이후 보고 대조 (#71 #72)

관리자는 원래 보고 확인이 만료·중단·취소된 뒤 정기 보고가 새로 들어온 기기를 구분한다. 수집 장애·보고 정지 상태는 별도로 둔다. 작업 성공, 복구 완료, 재실행 권한을 추정하지 않는다. 서버·재확인 가능 조건·알림 발송·개인 사용은 변경하지 않는다.

- W1 client/src/components/management/batchReceiptTiming.ts 신규 단독. export type ReceiptTiming="later"|"earlier"|"missing"|"held"|"other"; export function receiptTiming(item:BatchWatchItem,row:NonNullable<BatchWatchPage["followUp"]>[number],asOf:string):ReceiptTiming. 대상은 expired/interrupted/cancelled만, 나머지는 other. id 불일치, 종료 또는 기준 시각 비정상·종료가 기준 이후, 수집 장애·보고 정지·시각 보류는 held. never-reported와 두 근거 null이면 missing. 정상·지연·장기 미보고에서 양의 안전 순번과 유효 수신 시각이 기준 이하일 때만 종료 초과 later, 같거나 이전 earlier. 나머지 held. 기존 validTimestamp 사용. export function receiptTimingCounts(page:BatchWatchPage):ReadonlyMap<ReceiptTiming,number>|null, followUpCounts의 검증을 재사용하고 5종 0 포함.
- W2 client/src/components/management/BatchReceiptTiming.tsx 신규 단독. named ReceiptTimingFilter props {counts:ReadonlyMap<ReceiptTiming,number>, value:ReceiptTiming|"all", onChange:(value:ReceiptTiming|"all")=>void}. 기존 KLIC label/select data-testid batch-timing-filter, 필터 전 전체와 각 건수, export const timingLabels later '종료 후 수신', earlier '종료 시점 또는 이전 수신', missing '수신 기록 없음', held '대조 보류', other '대상 아님'. 원작업 3종·보류 조건과 이후 수신이 성공·복구를 뜻하지 않음을 안내한다.
- W3 client/src/components/management/BatchWatch.tsx 단독. followUp이 유효할 때만 W1·W2 연결, 기존 현재 보고 상태·검색·원작업 등과 교집합. 필터 변경 시 changeFilter 재사용으로 상세·선택·재시도 계획 폐기. 새 응답·모드 변경·초기화 시 all. 행 dl에 '미완료 종료 시각 대조' dd data-testid batch-timing-row 및 라벨. 원래 결과·카운트·재시도 판정 유지.
- W4 client/tests/management/batchReceiptTiming.test.ts 신규 단독. W1 세 상태, 경계, 수집 장애·정지·보류·미보고·불일치·역전·오류, 전체 분모·입력 불변 검증.
- W5 client/tests/management/followUpStatusView.test.ts 단독. Vite SSR 실제 결과에서 신규 선택지·대수·행·안내·후속 없는 응답 비노출·기존 회귀 검증.
- W6 integration/management/README.md 단독. 필터 기준·격리·정기 보고와 작업 결과 차이·수집 장애 우선 및 자동 재실행 금지 안내.
- 메인 320px 합성 OIDC·mTLS에서 원작업 취소 후 첫 수신, 장애·미보고 교집합, 필터 초기화, 기존 재확인·권한·무요청 검증. 실제 장애 전파·자동 통지 없음.
