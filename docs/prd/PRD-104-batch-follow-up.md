# PRD-104 일괄 확인 후속 대상과 현재 보고 상태 (#71 #64 #59 #101)
관리자는 원작업 ID로 전체 대상의 현재 등록과 조회 권한을 재검사하고 후속 점검 행만 좁혀 본다. 원작업의 미완료·제외와 현재 보고 지연·정지·장애를 구분한다. 읽기 전용. 기기 선택 변경, 재시도·자동 실행·권한 부여·개인 모드 변경 없음.
- GET /api/management/report-watch-batches/:operationId 에 X-Rete-Watch-Follow-Up: 1 단일 선택 시만 기존 응답에 asOf(UTC 밀리초)와 followUp:{id,status,lastReportAt,lastSequence}[] 추가. items 원순서와 길이·ID 동일, status 등은 BatchDeviceDetail과 동일. X-Rete-Watch-Attempts 동시 사용, POST 사용, 중복·오류는 400 invalid-watch-batch. 기본 GET·시도 조회·시작·과거 작업 계약 유지.
- W1 integration/management/server.mjs, registry/batch-watch.mjs, 필요시 registry/batch-device.mjs. registry.watchBatch(member,operationId,false,true) 선택. 기존 관리자 본인·전체 대상 현재 결속/세대·범위 검사 후 단일 트랜잭션과 단일 asOf, 기존 readDevice로 각 행의 item과 상태를 생성(중복 정산 금지), 기기별 감사 각 1행 및 batch read 감사 1행. 한 건이라도 불일치 또는 감사 실패면 전체 거부·롤백. 현재 정보로 원 결과를 교체 금지, waiting 정산은 기존대로. 목록 전체 해시 그대로.
- W2 integration/management/batch-follow-up.test.mjs 및 README.md. 혼합·현재 정지/해제·장애·기존 조회·기기 교체·비관리자·다른 관리자·감사 실패 롤백·시간 검증과 문서.
- W3 client/management/batchWatch.ts, batchDevice.ts, batchFollowUp.test.ts, client/src/components/management/contracts.ts. getWatchBatch 요청 includeFollowUp?:boolean (includeAttempts와 동시 true 금지), BatchWatchPage.followUp?:readonly {readonly id:DeviceId;readonly status:BatchDeviceDetail["status"];readonly lastReportAt:string|null;readonly lastSequence:number|null}[] 추가. 정확 필드·모드·순서·보고 상태와 시각·수신 순번·snapshotHash·권한 오류 검증. 기존 validBatchDevice 의미 재사용, 순환 의존 주의. 테스트.
- W4 client/src/components/management/BatchWatch.tsx, BatchFollowUp.tsx, 필요시 batchWatch.css와 batchTriage.ts, client/tests/management/batchFollowUp.test.ts. 명시적 '후속 점검' 버튼 data-testid=batch-watch-follow-up, 기존 작업 ID 조회와 동일 조건. 기존 선택 조회와 같이 이전 데이터·늦은 응답 제거. 원 결과와 별도 기기별 현재 보고 상태·마지막 순번·시각, 기준 시각과 전체 후속 점검 대수. 이 모드에서만 기존 attentionOnly 체크를 확장하여 원래 제외·미완료 또는 현재 status가 normal 외인 행 표시. 안내 문구와 검색·상태 교집합, 필터 초기화, 일반 모드 의미 유지. 과거·현재 구분, 재실행 가능성 추정 금지. KLIC 320px, SSR 회귀. 긴 파일은 필요시 별도 컴포넌트로 분리.
- 메인 합성 OIDC 및 mTLS, 320px Chrome과 기존 조회/감사/권한 회귀, 로컬 통합.

## 검토 반영
- W1 전체 snapshotHash(rows)는 일괄 조회당 한 번 계산해 readDevice에 공유. 기존 단건은 유지. 전체 최대 100대에서 대상 수에 선형, 기기별 정산·감사 각 1회. W2 100대도 확인.
- W3 순환 의존 회피를 위한 client/management/batchValidation.ts 분리 가능. W4 집계 data-testid=batch-follow-up-summary, 현재 보고 행 data-testid=batch-follow-up-row. 이전 상태 노출 방지와 기존 시도 모드 복귀 회귀.
