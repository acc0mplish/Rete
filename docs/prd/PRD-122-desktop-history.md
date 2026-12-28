# PRD-122 관리자 기기 상세의 데스크톱 빌드 보고 이력 (#59 #60 #62 #70 #101)
관리자가 현재 등록 결속의 최근 수락 보고 최대 20건에 대해 데스크톱 빌드 버전·프로필과 터미널·마이크 제외 플래그를 대조한다. 설치 성공·실행 권한·실제 기능을 추정하지 않는다. 이전 DB 자료 소급 금지. 개인·조회자·목록·기본 상세 계약 유지.
- GET /api/management/clients/:id 단일 X-Rete-Desktop-History: 1 선택 헤더, 중복·다른 값 400 invalid-query. 정책 헤더와 독립. 명시 요청 관리자만 device.desktopHistory 배열 반환, 조회자 요청 403. recentReports와 길이·순서·sequence 정확히 일치. 각 행은 {sequence,build}만. build는 null(미수집·미제공) 또는 기존 schemaVersion 1 desktopBuild 6필드(receivedAt 제외), 보고 OS·버전 일치. 이력은 과거 수신 근거이므로 정지나 지연 시에도 조회 가능. 기존 미지원 서버의 응답 필드 생략 허용. 재결속·세대 변경 이력 노출 금지.
- W1 integration/management/registry/reports.mjs 단독. report_history.desktop_build nullable TEXT 추가, 이행 전 SQL NULL 그대로 미수집. 새 보고는 build 또는 JSON null 저장. reports.write 기존 인자 뒤 desktopBuild 추가. reports.recent 기존 policyContext 뒤 desktopContext?:{sequence,desktopBuild} 전달된 경우만 desktopHistory 반환. 현재 순번과 최신 recentReports 대조, 미보고 시 빈 배열. 기존 행 SQL NULL은 최신 근거 있어도 null 허용. 새 행 최신 근거와 desktopContext.desktopBuild에서 receivedAt 제외한 전 필드 일치, 손상·모순·기능 동시 저장 시 503 unavailable. 기존 원자 쓰기·보존 유지. recentReports에 내부 열 유출 금지.
- W2 integration/management/{registry.mjs,server.mjs} 단독. 수락 트랜잭션에서 W1 마지막 인자로 기존 desktopBuild 또는 undefined 전달. registry.detail(member,id,includePolicy=false,includePolicyHistory=false,includeDesktopHistory=false). 헤더 미지정 시 기존 호출 인자 수 유지. 활성 시 W1 desktopContext에 saved.sequence와 desktopBuild 전달. 권한·기존 정책 조합 보존.
- W3 client/src/components/management/{contracts.ts,ManagementShell.tsx}, client/management/{inventory.ts,desktopHistory.ts} 단독. export interface DesktopHistoryEntry {readonly sequence:number;readonly build:Omit<DesktopBuild,"receivedAt">|null}. DeviceRecord.desktopHistory?, getDevice request.includeDesktopHistory?:true. canAssign일 때만 요청. export function validDesktopHistory(device:DeviceRecord,requested?:boolean):boolean. 정확 키·유효 스키마·recentReports 순서와 시각·OS·버전 일치, 최신 non-null은 현재 desktopBuild와 동일, 미요청 필드 거부. 미지원 응답 허용, 새로고침·권한 상실 시 숨김.
- W4 client/src/components/management/{DeviceDetail.tsx,DesktopHistory.tsx,desktopHistory.css} 단독. export function DesktopHistory({history,reports}) props history:readonly DesktopHistoryEntry[], reports:readonly RecentReport[]. 관리자 상세만, 갱신 중 숨김. data-testid=desktop-history, desktop-history-row. KLIC 320px, 한국어 접이식 details/summary, 순번·수신 KST·버전·프로필·두 플래그·미확인 구분. 바로 직전 수락 보고와 두 근거가 모두 있고 OS가 같을 때만 버전 문자열·프로필·제외 설정별 변화 표시. 누락 건너뛰기 금지. 근거 한계 안내.
- D1 integration/management/desktop-history.test.mjs 단독. 실제 DB 수락·누락·이행·재시작·정지·세대 교체·최근 20건·손상과 권한 테스트. 기존 policy-history.test.mjs 참고.
- D2 integration/management/desktop-history-http.test.mjs 단독. server.test.mjs HTTPS 도우미 패턴을 참고해 단일·중복·무효 헤더, 미지정·정책 조합 라우팅과 권한 검사. 실제 서버 정상 인증 픽스처 사용, 임의 제품 내보내기 금지.
- D3 client/management/desktopHistory.test.ts 단독. 합성 어댑터 회귀 검사. 정확 키·누락·순번·최신 모순·헤더·기존 호환 검증.
- D4 client/tests/management/desktopHistory.test.ts 및 integration/management/README.md 단독. 합성 Vite SSR 이력 행·미수집·시간·근거 및 관리자 한국어 문서. UI 문구 과적합 금지.
- 메인 합성 mTLS, OIDC 관리자·조회자 및 기존 DB·타입·독립 검토 두 건. 모든 작업자 타인 수정 보존, 재위임 금지.

## 검토 반영
- W1과 D1 reconcileReports로 누락 이력을 복구할 때도 SQL NULL. 신규 수락만 JSON null 또는 빌드. 현재 빌드가 있고 이력이 누락된 기존 DB 재시작 검증.
- W3와 D3 desktopHistory[0].build가 non-null인 때만 현재 근거 대조. 최신 미제공 시 과거 근거 허용. featureHistory와 동일 순번 non-null 빌드 충돌은 거부하고 검사.
- D2는 별도 파일 대신 integration/management/server.test.mjs만 수정. 해당 파일의 기존 헬퍼를 재사용한다. W2는 server.mjs 소유. 각자 지정 파일만 수정한다.

## 통합 검수 보완
- 같은 세대의 사업장 이동은 전송 순번을 보존하지만 현재 결속의 수신 시각과 보고 이력은 초기화한다. 미보고 판정은 수신 시각을 기준으로 하며 이전 순번을 초기화하지 않는다. 이전 보고가 없는 새 사업장에서는 빈 배열, 첫 신규 보고부터 해당 사업장 이력만 반환한다.

## 추가 회귀 검증
- Sol 5 integration/management/desktop-history.test.mjs 단독. 기존 fixture 재사용. 빌드 이력 INSERT 무시나 현재 빌드 저장 실패가 생기면 순번·기존 근거·이력이 함께 롤백되고 같은 새 순번을 다시 정상 수락하는지 검증.
- Sol 6 client/tests/management/desktopHistory.test.ts 단독. 기존 SSR fixture 재사용. 서로 다른 OS 사이의 변경 추정 금지, 미제공 근거를 건너뛰지 않음, 같은 OS의 인접 근거 비교를 검증. 중복 사례 방지.
