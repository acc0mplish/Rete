# PRD-102 일괄 보고 확인 결과와 설치본 시도 (#71 #59 #64 #101)
관리자는 본인이 시작한 일괄 확인에서 실제 보고 수신과 설치본 점유·시도 결과를 대조한다. 조회만 추가. 재시작·재전송·개인 모드·서비스 API·운영 데이터 변경 없음.
- GET /api/management/report-watch-batches/:operationId 에 X-Rete-Watch-Attempts: 1 단일 선택 시에만 기존 응답에 asOf(UTC 밀리초), attempts:{id,watchId,attempts:ReportWatchAttempt[]}[] 추가. items 불변. 원래 items와 길이·순서·id·watchId 일치, busy/suspended는 watchId null 및 빈 시도. 잘못된 헤더·중복·POST 사용 400 invalid-watch-batch. 기존 GET/POST·이력·기기별 조회 유지. 화면 기본 동작 불변.
- W1 integration/management/server.mjs, registry/batch-watch.mjs, registry/report-watch.mjs. 관리자·본인·전체 대상 결속 검증 후 기존 read 감사와 한 트랜잭션, 단일 now. 각 대상의 해당 과거 watchId로만 조회, 현재 다른 작업 섞임 금지. PRD-99 readAttempts(saved,watch,now)를 watch settle 이전에 재사용, 기기·세대·시작 시각과 작업 일치 확인, 손상·감사 실패 시 부분 노출 금지 및 롤백. 노출 필드 제한. 기존 호출 계약 유지.
- W2 integration/management/batch-attempts.test.mjs 및 필요시 batch-watch.test.mjs, README.md. 관리자·작성자·교체·제외·혼합·과거 작업·시간 정산·감사 롤백·손상 검증과 사용법.
- W3 client/management/batchWatch.ts, reportWatch.ts, batchAttempts.test.ts, client/src/components/management/contracts.ts. getWatchBatch 요청에 includeAttempts?:boolean, BatchWatchPage에 asOf?:string, attempts?:readonly {readonly id:DeviceId;readonly watchId:string|null;readonly attempts:readonly ReportWatchAttempt[]}[] 추가. 명시적 true만 GET 헤더. 정확 응답·순서·시각·시도·결과 일치 검증(기존 validAttempts 활용), 범위 오류와 snapshotHash 검증 유지. 기본과 선택 모드 혼용 금지. 테스트.
- W4 client/src/components/management/BatchWatch.tsx, BatchAttempts.tsx, 필요시 batchWatch.css, client/tests/management/batchAttempts.test.ts. 기존 작업 조회 옆에 동일 ID·동일 조건의 별도 '설치본 시도 조회' 버튼 data-testid=batch-watch-attempts, GET 선택에만 includeAttempts:true. 현재 결과 전체의 시도 발생 기기·동일 순번 수락·결과 미확인·제외 집계, 필터 적용 행별 WatchAttempts 재사용 또는 제외 안내. 일반 수신과 동일 순번 구분. 실패·수정·변경·기본 조회·접기 후 이전 시도 제거 및 늦은 응답 방지, 미확인 시작 보호. KLIC 320px, 한국어, SSR 회귀. 기존 파일 구조 한도 유의.
- 메인 합성 OIDC/mTLS 실서버와 Chrome·CLI, 기본 호환과 오류, 통합 검증.

## 검토 반영
- W1 선택 조회에서 report_lease_audit의 해당 작업별 시도 번호·최종 상태와 실제 시도 행을 대조한다. 전부 또는 마지막 행 유실 등 불일치 시 503 unavailable 및 전체 롤백. 필요시 registry/batch-attempts.mjs 새 파일 허용. 일반 조회 계약 유지. W2 관련 회귀.
- W1~3 시간 역행은 기존 interrupted, finishedAt=started_at, asOf가 finishedAt보다 이른 경우 허용. lease checking 전환과 기존 종료 유지 확인.
- W4 조회 버튼은 기존 작업 ID 입력을 사용한다. 별도 결과 행 시도 목록은 기존 WatchAttempts 사용. W3 계약은 위 명세대로. W1~4 동료의 파일을 변경하지 않는다.
