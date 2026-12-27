# PRD-22 · 등록 기기 관리 보고 정지와 해제

#58·#59·#64. 관리 콘솔에서 현재 등록 세대의 상태 보고 수락만 일시 중지한다. 보안 로그·원격 세션·네트워크 차단, 인증서 폐기, 앱 중지와 별개다. 조직 관리자가 상세에서 효과와 대상을 확인하고 실행한다. 개인 모드와 원격 제어 경로는 그대로 둔다.

- 활성 기기에만 제공한다. 목록·상세의 DeviceRow에 정지 중인 경우에만 reportSuspended:true. 상태 보고의 기존 수신 시각과 지연 판정은 그대로 유지하고 정지 표시를 함께 제공한다. 관리자 상세에만 reportControl:{id,generation,suspended,revision,events}를 항상 제공한다. revision은 현재 사업장 결속과 세대 및 마지막 전이 순번을 포함하는 불투명 소문자 64자리 hex이며 재시작·이동·교체·상태 전환 전에 받은 값은 유효하지 않다. events는 최신순 최대 20건 {action:'suspend'|'resume',actor,recordedAt}이고 서버 수신 UTC와 당시 관리자 회원 ID만 표시한다. 현재 결속의 이벤트만 반환한다.
- POST /api/management/report-controls/{id}의 본문은 {action:'suspend'|'resume',revision} 두 키다. 기존 Host·Origin·로그인·관리자·X-Rete-Scope-Revision·Content-Type·4096바이트·쿼리 금지·본문 수신 후 재검증을 적용한다. 성공은 ReportControl 원본 DTO. 잘못된 본문은 400 invalid-control, 권한 부족 403, 비활성·다른 결속 404, 오래된 revision이나 이미 같은 상태 409 stale-control이다.
- W1 GH-101 integration/management/{registry.mjs,registry/report-control.mjs,report-control.test.mjs,registry-projection.test.mjs}. registry.controlReport(member,id,body) 트랜잭션에 권한·현재 결속·revision 검증과 감사 기록을 원자적으로 포함한다. 정지 상태는 id와 등록 세대에 결속하며 동일 세대 이동·재시작은 정지를 유지한다. 세대 교체·퇴역 뒤 재편입은 이전 정지를 승계하지 않는다. 이전 이벤트는 저장하되 새 결속에 노출하지 않는다. 유효한 보고도 정지 중이면 403 forbidden으로 거절하며 순번·수신 시각·기능·이력은 바뀌지 않는다. 해제 후 마지막 수락 순번보다 큰 보고만 허용한다. 목록 추가 조회는 일괄 처리한다. 동시성·재기동·이동·교체·권한·롤백 검사 포함.
- W2 GH-101 integration/management/{server.mjs,server/http.mjs,server.test.mjs}, client/management/{inventory.ts,inventory.test.ts,reportControl.ts}. 위 HTTP와 Inventory 선택 메서드 controlReport(id:DeviceId,body:{action:'suspend'|'resume',revision:string},request:LiveInventoryRequest & {readonly scopeRevision:ScopeRevision}):Promise<ReportControlResult> 구현. ReportControlResult는 InventoryResult<ReportControl> 또는 {ok:false,error:{status:409,code:'stale-control'}}. 상세의 reportControl이 있으면 ID·세대·상태·revision·이력 형식을 검증한다. POST는 응답의 대상과 의도한 상태를 확인한다. 실패 시 POST 재시도 금지. 지연된 401/403도 상위 처리기로 전달한다.
- W3 GH-100 client/src/components/management/{contracts.ts,ManagementShell.tsx,ReportControlPanel.tsx,reportControl.css}와 client/tests/management/reportControl.test.ts. 위 계약을 정의하고 실제 관리자 상세에서만 표시한다. 기기 ID·세대·영향 안내와 취소 가능한 2단계 확인, 전이 이력과 시간 표시. 요청 중 중복 금지. 성공은 상세와 목록을 재조회하고 자동 재전송하지 않는다. 409·404·응답 유실은 결과를 단정하지 않고 다시 조회만 제공한다. 갱신·다른 기기·화면 이탈·계정 교체 때 이전 상태와 응답 폐기. 늦은 401/403은 세션 검증 콜백에 전달한다. KLIC 계층 및 390px. testid report-control, request-suspend, request-resume, confirm-control, cancel-control, reload-control.
- W4 GH-100 client/src/components/management/{ManagementHome.tsx,DeviceDetail.tsx,list.css,detail.css}와 client/tests/management/{home.test.ts,detail.test.ts}. reportSuspended인 경우 목록과 상세에 '관리 보고 정지'를 표시하고 상세의 이전 보고를 현재 상태로 오인하지 않도록 설명한다. 상위 권한과 무관하게 행 자체의 정지 표시만 사용하고 이력·조작은 추가하지 않는다. testid report-suspended-row, report-suspended-detail.
- W5 GH-101 integration/management/tests/acceptance/report_control.py. --config server.json --chrome으로 신선한 합성 환경에서 OIDC 390px 관리자 취소·정지·해제, mTLS 정지 중 거절·해제 뒤 동일 순번 수락, 조회자 접근 제한, 409 및 갱신, 목록·상세·이력·좁은 화면 검증. 기존 check.py, reports.py 재사용.

퇴역·정지·삭제는 구분한다. 원격 작업 배포·정지 시 세션 회수 및 외부 통지는 이 변경의 대상이 아니다.

## 독립 검토 반영

- 현재 서버의 설정과 DB의 활성 ID·사업장·세대·인증서 결속을 먼저 대조한다. 일치하지 않거나 현재 대상이 없으면 404다. 일치하는 현재 대상이 있으면 과거 이동·교체·재시작 전 revision은 모두 409다. 과거 결속을 역추적하지 않는다. 관리 보고 역시 현재 서버 설정의 세대·지문과 일치해야 한다.
- 이동 직후에는 suspended:true이며 현재 결속의 events가 비어 있을 수 있다. 요청 본문에 별도 행위자나 기기 ID를 받지 않는다. 요청과 다른 응답 ID·상태, 상세의 enrollment.generation 또는 reportSuspended와 모순되는 reportControl은 거부한다. W2 응답에 있는 항목만 검증하고 기존 서버의 제어 미지원 상세는 유지한다.
- W3은 확인 후 POST가 성공해도 새 상세 재조회 전에는 다음 조작을 열지 않는다. 제어는 배정 편집과 별도다. 보고 수락 정지가 접속 차단을 의미하지 않음을 명시한다. W4는 정지 중에도 마지막 수신 정보와 상태 판정이 무엇인지 보여 준다.
