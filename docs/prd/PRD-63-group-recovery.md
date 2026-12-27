# PRD-63 사업장·그룹별 지연 후 보고 확인 (#72 #59 #62 #71 #101)

관리자는 조직 화면에서 사업장·그룹 상태 조회 뒤 최근 24시간 동안 지연 후 보고가 다시 들어온 기기를 확인한다. 첫 수신 뒤 다음 보고가 필요한 기기를 우선 확인하고, 같은 기기 ID로 다시 조회해 두 번째 수신 시각을 대조한다. PRD-31의 현재 결속별 최신 근거 하나만 읽는다. 과거 이벤트 전수, 장애 원인 해소, 접속 가능·복구·종료 판정, 외부 통지·새 명령·저장·개인 경로 변경 없음.

## 서버와 데이터 계약

- 사람 관리자 GET /api/management/group-recoveries?site=ID&group=HASH&phase=observing&device=ID. site 필수, group·phase·device 선택. site는 기존 설정의 공백 아닌 유니코드 ID를 원문 그대로 대조. group 64자 소문자 hex, phase observing|confirmed, device 정확한 isDeviceId. 빈값·기타 키·중복·본문 거부. PRD-57과 같은 인증·revision 및 registry 관리자 재검사. registry.groupRecoveries(member,params) 읽기 트랜잭션 내 한 번의 asOf. 미허용·없는 사업장, 타 사업장·사라진 그룹은 동일 404. 그룹 존재는 전체 활성 기기 기준이며 보고 조건·정지·검색 전에 판정한다. 다른 범위의 device는 빈 결과. 미분류는 사업장 전체에만 포함.
- readScopedDevices와 PRD-57 site+group digest 사용. reportState(saved,asOf) normal인 기기만 기존 reportRecovery.read(saved,asOf)로 판정. 현재 결속·순번·정지·장애·미래 수신 제외 유지. firstAt이 from 초과 asOf 이하인 최신 근거만. from은 asOf - 86400000ms. 조회 부작용 금지. 목록과 기존 상세 응답 불변.
- 응답 정확히 {scopeRevision,asOf,from,siteId,groupId,phase,device,counts,items}. 생략 조건은 null. counts={observing,confirmed}는 scope 및 device 적용 후 phase와 행 제한 전. items는 phase 적용 후 최대 20개, 관찰 중 우선, 같은 단계는 firstAt 내림차순, 동률 id 코드단위 오름차순. 각 행 {id,generation,lastReportAt,recovery}에서 recovery는 기존 ReportRecovery의 4개 필드만. 원문 별칭·기기명·결속·IP·토큰 제외.
- W1 integration/management/{registry.mjs,registry/group-recoveries.mjs,server.mjs}. W2 integration/management/{group-recoveries.test.mjs,server.test.mjs}. 실제 SQLite, 180초 및 24시간 경계·미래·정지·장애·교체·그룹 이동, 20+1·정렬·기기 필터 우선, 권한·입력, 조회 부작용 없음 검증.
- W3 client/src/components/management/contracts.ts 및 client/management/{inventory.ts,groupRecoveries.ts,groupRecoveries.test.ts} 소유. GroupRecoveriesQuery extends GroupHealthQuery {phase:ReportRecovery["phase"]|null;device:string|null}. GroupRecoveryItem 및 GroupRecoveriesPage extends GroupRecoveriesQuery. Inventory.getGroupRecoveries?(query:GroupRecoveriesQuery,request:{scopeRevision:ScopeRevision,signal:AbortSignal}):Promise<InventoryResult<GroupRecoveriesPage>>. PRD-57 방식. 정확한 키·시각 관계와 24시간 범위, 최신 수신 180초, 합계·길이·단계별 개수·정렬·중복·질의 대조, 취소 후 인증 오류 전달.
- W4 client/src/components/management/{GroupHealth.tsx,GroupRecoveries.tsx,groupRecoveries.css} 및 client/tests/management/groupRecoveries.test.ts. 성공한 GroupHealth 하단 관리자 전용 접이식 조회. 명시 조회 전 요청 없음. 단계(전체 빈 값)·기기 ID·재조회, 각 단계 기기 수·현재 표시 한도·0건과 시각 안내. 기기별 서버 수신 시각·등록 세대와 해당 ID로 좁혀 다시 조회하는 버튼. 사라진 그룹의 활성 404는 GroupChanges와 동일하게 부모 결과 전체 폐기. 변경·닫기·재조회·권한 변경에서 잔존 결과와 지연 응답 차단. KLIC 계층·390px. data-testid=group-recovery-toggle, group-recovery-phase, group-recovery-device, group-recovery-read, group-recovery-row, group-recovery-follow. SSR·취소 회귀 포함.
- 메인은 합성 시계·OIDC·mTLS Chrome 390px에서 지연 뒤 첫 수신과 두 번째 수신, 조건 변경과 사라진 그룹, 권한 분리 검증. 관리 테스트·타입과 독립 SHA 검토 2건.

## 사전 검토 반영

- **W1·W3·W4 — 사업장 범위 일치.** 기존 `registry/group-health.mjs`와 `client/management/groupHealth.ts`는 ASCII ID만 허용. Unicode 사업장은 상위 조회부터 실패. 두 파일의 검증 변경과 회귀 검증을 소유 범위에 추가하거나 PRD-63 범위를 기존 GroupHealth 허용 ID로 제한.
- **W3 — 근거 시각 계약 명시.** 기존 `client/management/reportRecovery.ts`와 동일하게 UTC ISO 밀리초, `firstAt - previousAt > 180000`, observing은 `confirmedAt === null && firstAt === lastReportAt`, confirmed는 `0 ≤ confirmedAt - firstAt ≤ 180000 && confirmedAt ≤ lastReportAt`. 이후 정상 보고로 `confirmedAt` 갱신 금지.
- **W2·W3 — 서버 시계 경계 명시.** `0 ≤ asOf - lastReportAt ≤ 180000`, `from < firstAt ≤ asOf`. `previousAt`은 24시간 밖 허용. 브라우저 현재 시각·부모 GroupHealth의 `asOf`와 비교 금지.
- **W4 — 동일 기기 재조회 조건 명시.** 추적 버튼은 `device=id`, `phase=null`로 재조회. observing 필터 유지 시 confirmed 전환 결과 누락. `generation` 또는 `firstAt` 변경 시 이전 지연의 두 번째 수신으로 표시 금지.
- **W1·W3 — Unicode 사업장 진입 경로 수정.** `registry/group-health.mjs:23`, `client/management/groupHealth.ts:11` 모두 ASCII ID만 허용함. 부모 조회 실패로 복구 패널 접근 불가. 두 파일과 기존 회귀 테스트를 소유 범위에 추가. 한글·공백 포함 ID 원문 왕복 검증.
- **W4 — 후속 조회 시 `phase=null` 명시.** `observing` 유지 시 두 번째 보고 후 `confirmed` 기기가 결과에서 사라짐. 해당 ID만 유지하고 전체 단계로 즉시 재조회. 등록 세대·`firstAt` 변경 시 동일 근거의 후속 수신으로 표시 금지.
- **W3 — 시간 검증 경계 명문화.** 기존 `reportRecovery.ts`와 동일하게 최초 지연 `>180초`, 확인 간격 `0~180초`, `confirmedAt ≤ lastReportAt` 적용. 동일 시각 확인과 세 번째 보고 이후 확인 시각 보존 회귀 추가.
- **W4 — 형제 패널 경합 검증 추가.** `GroupChanges`와 복구 패널 동시 조회 중 활성 404 발생 시 부모·양쪽 결과 폐기. 이전 요청의 지연 404는 새 부모 결과 유지. 취소 후 401·403은 기존 세션 처리기로 전달.
- 결론: W1은 registry/group-health.mjs, registry/group-changes.mjs, registry/validation.mjs도 소유. W3은 client/management/{groupHealth.ts,groupChanges.ts}도 소유. 세 API에 공통 사업장 검증 사용. 기존 64자 제한·잘못된 입력 거부 유지, 한글·공백 지원. Unicode 문자·결합 표시·숫자·일반 공백·밑줄·하이픈 1~64 코드포인트, 공백만 거부, 정규화·trim한 값으로 조회 금지. 기기 ID 규칙은 변경하지 않는다. W2와 W3은 새 테스트 파일에서 세 경로의 한글과 내부 공백을 검증. 다른 기호·긴 ID 호환은 별도 과제.
- W4 후속 조회 버튼은 단계 전체로 바꿔 즉시 재조회. 기기별 현재 근거만 표시하고 지연 사건의 동일성이나 해결을 추정하지 않는다.
