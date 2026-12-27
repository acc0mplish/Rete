# PRD-32 · 다음 상태 보고 확인 작업

#59·#62·#64·#72. 조직 관리자가 기기 상세에서 다음 정기 보고가 15분 안에 서버에 수락되는지 확인하는 작업을 시작·조회·취소한다. 서버 내부 대기 기록만 만든다. 클라이언트에 명령을 내려 보내거나 주기·보고 내용을 바꾸지 않는다. 원격 실행 lease·재시도, 확정적인 기기 복구·설치 판정과 별개다. 개인·미리보기 보존.

## 계약

- 실제 관리자 브라우저 GET/POST /api/management/report-watches/<id>. 현재 세션·조직·권한·사업장·활성 결속 검증. X-Rete-Scope-Revision 필수. GET은 본문 금지, POST는 정확한 Origin과 JSON 타입·4096바이트 제한·본문 전후 권한 확인. 쿼리 금지. GET은 현재 결속의 가장 최근 작업, 없으면 null을 담는다. POST는 정확히 {action:'start'|'cancel',operationId,revision}. operationId는 클라이언트 생성 소문자 UUIDv4, 취소는 시작한 ID 재사용. revision은 상세의 reportControl.revision. 오류 400 invalid-watch, 409 stale-watch, 권한은 기존과 같다.
- 응답은 정확히 {id,generation,revision,watch}. revision은 현재 reportControl.revision, generation은 등록 세대. watch는 null 또는 정확히 {operationId,state,startedAt,expiresAt,finishedAt,sequence}. state는 waiting|received|cancelled|expired|interrupted. UTC ISO 밀리초. expiresAt=startedAt+900000ms. waiting은 finishedAt=null. received는 더 높은 순번의 첫 수락 시각과 양의 안전 정수 sequence를 기록한다. 다른 상태는 sequence=null. cancelled는 취소 시각, interrupted는 수신 정지 시각. expired는 만료 시각으로 종결한다. 마감 시각 이상에서는 만료가 우선이다. 서버 현재 시각이 시작 전으로 역전되면 interrupted로 기록하고 finishedAt은 startedAt을 사용한다.
- 시작은 정지 중 금지. 현재 결속에 하나만 대기 가능. 동일 주체·동일 결속·동일 ID의 start 재전송은 새 작업을 만들지 않고 해당 작업을 반환한다. 과거 작업 ID가 최신이 아니라면 409. 다른 주체의 ID 재사용은 409. 취소는 시작한 관리자와 현재 동일 결속·동일 ID의 waiting만 가능하며 동일 취소 재전송은 cancelled 반환. 다른 관리자도 최신 작업 조회 가능. 오래된 revision은 항상 409. 취소·만료·정지된 작업은 다시 살아나지 않으며, 이동·교체·퇴역하면 이전 결속 기록을 노출하지 않는다.
- SQLite 작업과 전이 감사는 한 트랜잭션에서 처리한다. 최초 생성 및 각 상태 전이마다 한 번만 기기·세대·결속·작업 ID·주체(시스템 전이는 시스템으로 구분)·상태·서버 시각·해당 순번을 보존한다. 비밀·원본 보고 금지. 시작 시 기준 순번 저장. 재시작 유지, 만료는 조회·변경·보고 발생 시 지연 반영. 유효 보고 수락 트랜잭션에서만 received, 정지 트랜잭션에서 interrupted로 전이한다. 중복·역순·거절된 보고로 전이하지 않는다. 장애 표시 중에도 실제 수락 여부만 관찰한다. 감사 실패 시 원자적으로 롤백한다.

## 분배

- W1 GH-101 integration/management/{registry.mjs,registry/report-watch.mjs,report-watch.test.mjs}. registry.reportWatch(member,id,body?)를 제공한다. body 생략은 GET. 기존 reportControl.read(saved).revision 및 actorHash, isOperationId 재사용. 재시작·전환·시계·중복·다중 관리자·원자성 회귀 테스트. 테이블 report_watch, report_watch_audit.
- W2 GH-101 integration/management/{server.mjs,server/http.mjs,server.test.mjs}. 보호된 경로와 거부 테스트. 서비스 Bearer 및 보고 포트와 분리. 응답은 registry 반환값 그대로.
- W3 GH-101 client/management/{inventory.ts,reportWatch.ts,reportWatch.test.ts}. 어댑터 구현과 엄격 DTO·필드/시각/상태/ID·요청 일치·오류 테스트. 권한 우선, 응답 손실 시 자동 재전송 금지. GET/POST 메서드는 아래 W4 타입을 사용한다. 양쪽을 합쳐 검사한다.
- W4 GH-100 client/src/components/management/{contracts.ts,ManagementShell.tsx,ReportWatchPanel.tsx,reportWatch.css}, client/tests/management/reportWatch.test.ts. ReportWatch, ReportWatchView, ReportWatchCommand, ReportWatchResult=InventoryResult<ReportWatchView>|{ok:false,error:{status:409,code:'stale-watch'}}. Inventory의 선택 메서드 reportWatch?(id:DeviceId,body:ReportWatchCommand|null,request:LiveInventoryRequest & {readonly scopeRevision:ScopeRevision}):Promise<ReportWatchResult>, null은 GET. 조직 실제 관리자 상세에서 reportControl과 메서드 모두 있을 때만 수동 펼침, 조회·시작·취소·다시 조회 지원. 정지 시 시작 비활성. UUID는 crypto.randomUUID(). 세대/제어 revision 불일치 시 결과 숨기고 상세 갱신 안내. 중복 클릭·이전 기기/세션 결과 방지, 늦은 권한 오류 처리, 전송 결과 미확인 시 재조회만. 수신 시각·기한·순번·ID와 상태를 한국어로 표시하고 자동 보고 요청이 아님을 명시한다. KLIC·390px. testid watch-toggle, watch-start, watch-cancel, watch-refresh, watch-state. 수동 시작과 취소는 각 1클릭, 변경은 서버 대기 기록에 한정한다.

메인에서 실제 로컬 OIDC·mTLS·Chrome 합성 데이터로 통합 검증. GH-100 선병합, API 미지원 시 숨김.

## 독립 검토 후 최종 계약 (앞선 문구보다 우선)

- operationId는 report_watch 전체 UNIQUE. 다른 기기·세대·결속·주체에서 재사용 시 409. 최신은 서버 삽입 순번으로 결정한다. 결속별 waiting 부분 UNIQUE 인덱스 필수. 재시작 후 현재 revision으로 동일 작업 ID 재요청 시 중복 생성 금지. 지연 만료·시계 역전 반영 후 취소 등이 409여도 전이와 감사는 커밋한 다음 오류를 반환한다.
- W1은 관리자 상세 device에만 reportWatchSupported:true를 추가한다. W4는 DeviceRecord.reportWatchSupported?:true를 선언하고 이 값과 메서드가 모두 있을 때만 표시한다. W3는 404로 미지원 여부를 추정하지 않는다.
- W1·W3·W4. watch에 canCancel:boolean을 추가해 정확히 7필드. waiting이며 actorHash가 현재 관리자와 일치할 때만 true, 서버에서 취소 권한 재검증. canCancel이 false이면 취소 버튼 숨김. ReportWatchResult 실패 타입에 {ok:false,error:{status:400,code:'invalid-watch'}} 추가. 409는 stale-watch. UI 상태 data-testid watch-state는 작업이 없을 때도 존재하며 '대기 중', '수신 확인', '취소됨', '만료됨', '중단됨', '기록 없음'을 사용한다. GET 응답과 POST 응답 모두 ReportWatchView 형태를 사용한다.
