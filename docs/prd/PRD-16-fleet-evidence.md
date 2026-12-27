# PRD-16 · 분류 대상 대조와 기기별 보고 간격

#59·#71·#72 조직 관리자 검증용. 개인 모드·전송·등록·세션 설정은 유지한다.

1. W1 GH-101 integration/management/registry/receipts.mjs 및 해당 서버 테스트. 기존 권한·결속 검증 후 저장된 targets 원래 순서대로 JSON.stringify(targets.map(t => [t.id,t.generation])) UTF-8의 SHA-256 소문자 hex를 snapshotHash로 반환한다. 기존 기록도 지원하며 별도 DB 변경 없음. 변경 결과·내부 binding·사람 정보는 해시 대상에서 제외한다. 고정 벡터와 재시작, 순서·세대 변화를 검사한다.
2. W2 GH-101 client/management/inventory.ts 및 inventory.test.ts. 기존 검증 뒤 Web Crypto로 같은 값을 재계산한다. 불일치·누락·계산 실패는 unavailable, 취소는 기존 신호 규칙 유지. 검증 중 대상이나 세대가 바뀐 결과를 표시하지 않는다. 양쪽 계약 통합 후 타입 검사한다.
3. W3 GH-100 client/src/components/management/{contracts.ts,AssignmentReceiptView.tsx,assignment.css} 및 관련 client/tests/management/ 영수증 테스트. AssignmentReceipt에 필수 snapshotHash 추가. 결과표에 대상 수·전체 해시와 변경/동일/전체 결과 필터(각 건수)를 제공한다. 기존 표시 유지, 최초 전체, 새 작업이면 초기화, 원본 순서·전체 합계 보존. KLIC 계층, 390px, 키보드 대응. data-testid receipt-hash, receipt-filter (native select 값 all, updated, unchanged). 서버 재요청 없음.
4. W4 GH-100 client/src/components/management/DeviceDetail.tsx 및 detail.css, client/tests/management/detail.test.ts. 최근 보고 내역의 바로 이전 수락 보고와 수신 간격을 최신 항목부터 표시한다. 접힌 세 번째도 실제 네 번째와 비교한다. 오래된 끝 행은 비교 자료 없음. 잘못된 시각·역전·순번 역전은 비교 불가. 180초 초과·900초 초과 간격을 텍스트로 구별하고 정확한 경계 검사. 수집 장애 중에는 간격만 제공하고 지연 판정을 생략한다. 최신 상태 정상, 수집 장애 없음, 최신 수신 시각 일치, 최근 두 보고가 서로 다른 증가 순번이고 유효 간격 0~180초인 경우에만 '최근 2회 수신 간격 정상' 표시. 보고 순번 공백만으로 장애나 복구를 확정하지 않는다. KLIC 계층과 좁은 화면 유지.
5. 통합 검사에서 HTTPS/OIDC Chrome으로 분류 결과와 해시·필터 및 최근 보고를 확인한다. 이 검증은 저장된 분류 스냅샷 정합성에 한정한다. 서명, 원격 정책 실행·재시도, 장애의 자동 종료와 통지는 별도 과제다.

## 독립 검토 반영

- W1 서버 검사는 receipts.test.mjs 및 server.test.mjs를 포함한다. W5 GH-101 integration/management/tests/acceptance/receipts.py가 고정 키 비교에 snapshotHash를 추가하고 Python 독립 해시·모바일 필터 변경과 전체 복원을 검증한다. W6 GH-101 integration/management/tests/acceptance/reports.py가 2회 간격 정상 문구 및 단일 보고의 문구 부재를 검증한다. 기존 검사를 유지한다.
