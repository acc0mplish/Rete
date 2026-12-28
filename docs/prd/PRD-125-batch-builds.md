# PRD-125 일괄 보고 확인과 최신 데스크톱 빌드 근거 대조 (#71 #59 #64 #60 #101)
관리자가 본인의 작업 ID로 조회한 기기별 마지막 보고가 원작업 수신 순번과 같은지 구분하고 현재 데스크톱 근거를 확인한다. 후속 보고를 원작업 실적으로 취급하지 않는다. 재실행·배포·권한 변경·개인 경로 변경 없음.
- 기존 GET /api/management/report-watch-batches/:operationId 단독 헤더 X-Rete-Watch-Builds: 1. attempts·follow-up 동시 사용, POST·중복·다른 값 400 invalid-watch-batch. 명시 모드에서만 기존 followUp 응답(asOf, followUp 포함)에 builds:{id,build:DesktopBuild|null}[] 추가. items와 순서·길이·ID 동일. DesktopBuild는 기존 현재 근거 정확히 7필드, receivedAt은 followUp.lastReportAt과 같고 lastSequence 필수. 정지·장애 시도 마지막 근거만. 근거 없음은 null, 이전 보고로 보간 금지. 일반·후속·시도 계약 유지.
- W1 integration/management/registry/batch-watch.mjs 및 필요시 새 registry/batch-builds.mjs 단독. watchBatch(member,operationId,false,false,true) 다섯 번째 includeBuilds. 모드 충돌 거부. 기존 관리자 본인·모든 대상 결속 확인 후 같은 트랜잭션과 한 시각, 기존 readDevice 및 감사 각 1회와 batch read 감사 1회. createDesktopBuildStore(db).readBindings로 일괄 조회. PRD-122 최신 report_history.desktop_build와 현재 근거 대조, SQL NULL 이행 예외, 최신 순번·시각·필드 불일치·손상 시 503 및 감사 롤백. 미보고/사업장 이동은 보존 순번과 구분. 추가 기기별 쿼리 금지.
- W2 integration/management/{server.mjs,server.test.mjs} 단독. 헤더 검증과 라우팅 및 실제 HTTPS 경로 회귀. 기존 인자 수 유지.
- W3 client/src/components/management/contracts.ts 및 client/management/batchWatch.ts 단독. getWatchBatch includeBuilds?:boolean. BatchWatchPage.builds?:readonly {readonly id:DeviceId;readonly build:DesktopBuild|null}[] 추가. 세 모드 상호 배타, builds 모드만 followUp+builds 응답. 정확한 키·순서·반환 상태·시각·빌드 유효성 검사, 혼합·누락·불일치 거부.
- W4 client/src/components/management/{BatchWatch.tsx,BatchBuilds.tsx} 단독. 기존 후속 점검과 같은 조건의 명시적 버튼 data-testid=batch-watch-builds. settleBatchWatch 모드 일치·취소·권한·이전 결과 제거 유지. 기존 followUp 화면과 필터 동작 보존. export function BatchBuildRow({item,row,build}) props item:BatchWatchItem,row:NonNullable<BatchWatchPage["followUp"]>[number],build:DesktopBuild|null. data-testid=batch-build-row, className=rm-batch-build. D1 문구로 원작업 순번 관계와 최신 버전·OS·프로필·두 제외 설정 또는 미확인 표시. 전체 근거 있음·없음과 원작업 동일 순번의 근거 수, 최신 근거는 설치 성공·원작업 당시 빌드를 보장하지 않음 안내 data-testid=batch-build-summary. D3 CSS import.
- W5 integration/management/batch-builds.test.mjs 단독. 실제 SQLite 기기별 혼합·최신 교체·동일/후속 순번·미보고·기본 호환·재결속·작성자·감사 개수 및 롤백·손상·이행 검증.
- W6 client/management/batchBuilds.test.ts 단독. 실제 어댑터 헤더·모드 조합·필드·순서·시각·권한·취소·호환 회귀.
- D1 client/src/components/management/batchBuildRelation.ts 단독. export function batchBuildRelation(item:BatchWatchItem,lastSequence:number|null):string 한국어로 미보고, 원작업 수신 없음, 동일 순번, 후속 보고 구분.
- D2 integration/management/README.md 단독. 한글 운영 안내.
- D3 client/src/components/management/batchBuilds.css 단독. .rm-batch-build에 한정한 KLIC 320px dl dt dd 레이아웃.
- D4 client/tests/management/batchBuildRow.test.ts 단독. BatchBuildRow 합성 Vite SSR. 근거 표시·미제공·비노출 검사.
- 메인 합성 OIDC·mTLS Chrome 320px, 일반·후속·시도 회귀, 단위·타입·독립 검토 두 건.
