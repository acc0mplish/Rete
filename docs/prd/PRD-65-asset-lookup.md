# PRD-65 설치본 ID로 등록 상태와 세대 대조 (#58 #57 #64 #101)

관리자가 현장 기기의 정확한 설치본 ID와 선택 입력한 등록 세대를 현재 서버 기록과 대조한다. 설치 예정, 활성 등록, 퇴역, 확인 가능한 기록 없음을 분리한다. 설치 예정은 등록 대수에 포함하지 않는다. 기존 설정이 설치 예정과 기존 설치 ID의 중복을 금지한다. 이 제약을 유지하고 이름·코드 일치나 다른 사업장 기록으로 자동 병합하지 않는다. 관리 해제·삭제·인증서 변경·접속 권한·개인 모드 변경 없음.

## API와 표시

- 사람 관리자 전용 GET /api/management/asset-lookup?device=ID, registry.assetLookup(member,params). 하나의 device 필수, isDeviceId 대소문자 정확 일치, 그 외 쿼리·중복·본문 거부. 서비스 Bearer 거부, authorizedMember(...,true)와 scopeRevision 및 registry 인증·관리자 재검증. 기대 세대는 브라우저에서만 대조하며 요청에 전송하지 않는다.
- 정확히 {scopeRevision,asOf,id,record}. asOf 서버 UTC ISO ms. 조회 범위 밖·미존재·결속 불일치·모순은 같은 HTTP 200 record:null. record는 planned {kind:"planned",siteId,name}, active {kind:"active",siteId,name,generation,lastReportAt,suspended,collectionOutage,event,recordedAt}, retired {kind:"retired",siteId,generation,retiredAt} 중 하나. lastReportAt은 UTC ISO ms 또는 null, suspended는 보고 정지 여부. 활성 event는 registered|baseline|moved|replaced|reactivated. 이전 세대나 입력 원문 이름을 추정하지 않는다.
- 동일 transaction에서 현재 허용 사업장·계획 자산·installation·assignment와 enrollment_event의 최종 sequence 1건 대조. active는 findBound와 inScope로 실제 현재 세대·등록 지문·사업장 확인, 최종 이벤트 site·generation도 일치할 때만. retired는 inactive이고 최종 이벤트 retired·세대 일치·현재 범위 내인 경우에만. planned는 해당 ID의 installation이 없어야 한다. 최종 이벤트를 범위 필터 전에 선택. 지문·인증서·토큰·담당자·원문 보고·이전 사업장 미노출. 성공 0건 포함 asset_lookup_audit(organization_id,actor_hash,recorded_at,returned_count) STRICT 전부 NOT NULL, returned_count 0 또는 1, actorHash(access.configured), asOf 사용. 1행 미기록·COMMIT 오류는 결과/존재 여부 반환 금지. 조회가 등록·상태·신뢰를 변경하지 않는다.
- W1 integration/management/{registry.mjs,registry/asset-lookup.mjs,server.mjs}만 소유. W2 integration/management/{asset-lookup.test.mjs,server.test.mjs}만 소유. 실제 SQLite에 예정→등록·첫 보고·정지·이동·교체·퇴역·재등록, 최신 이벤트·권한·결속, 동일 이름·ID 대소문자, 감사 실패·부작용 없음, HTTP 검증.
- W3 client/src/components/management/contracts.ts, client/management/{inventory.ts,assetLookup.ts,assetLookup.test.ts} 소유. export type AssetRecord, interface AssetLookup {scopeRevision:ScopeRevision;asOf:string;id:string;record:AssetRecord|null}. Inventory.getAssetLookup?(id:string,request:{scopeRevision:ScopeRevision,signal:AbortSignal}):Promise<InventoryResult<AssetLookup>>. OrganizationViewProps.assetLookup?:ReactNode. get(...,signal,scopeRevision,true), checkRevision. 정확한 필드·ID·세대·이벤트·UTC 시각·타입 검증. 활성 보고 시각의 미래 값은 오류로 단정하지 말고 W4가 표시. 추가 필드 차단.
- W4 client/src/components/management/{ManagementShell.tsx,OrganizationView.tsx,AssetLookup.tsx,assetLookup.css}, client/tests/management/assetLookup.test.ts 소유. 조직 화면 상단 가까이 명시적 열기, 정확한 ID·선택 등록 세대(1 이상 안전 정수, 소수·지수·선행 0 제외) 입력 후 조회. 세대 미입력은 대조하지 않음, planned/null은 비교 불가, active/retired만 입력값과 일치·불일치 표시. 본인 기기·접속 가능 판정 금지. 표시 이름과 사업장 ID, 마지막 등록 사건·보고 수신 시각과 첫 보고 대기·보고 정지·장애 경고, 미래 수신 시각 주의, 퇴역과 삭제 구분. 현재 세션 허용 사업장 검증, preview·조회자 차단, 고유 키, 편집·접기·새 요청·세션 갱신 시 이전 결과 제거와 지연 오류 세션 처리. KLIC 390px. data-testid=asset-lookup-toggle, asset-lookup-id, asset-lookup-generation, asset-lookup-read, asset-lookup-result. SSR 및 지연 응답·세대 검증.
- 메인은 합성 OIDC·mTLS Chrome에서 기기 ID 조회와 기대 세대 로컬 보존, 보고 정지·재기동 후 퇴역, 감사 장애 검증. 관리 테스트·타입 및 최종 SHA 독립 검토 2건.

## 독립 검토 반영

- **L8–9 등록 정합성** — `planned`는 `installation`, `assignment`, `enrollment_event` 모두 부재해야 함. `retired`는 현재 `assignment`와 승인 기기 설정도 부재해야 함. 모순 시 `record:null`, 감사 0건.
- **L8 개인정보** — `name`은 현재 승인 설정 또는 계획 자산에서만 취득. `collectionOutage`는 `outages.has(site)`의 boolean으로 고정. 장애 상세 객체·등록 후보 정보 반환 금지.
- **L10 권한 검증** — 유효한 관리자 쿠키와 서비스 Bearer 동시 제출, 이전 `scopeRevision`, 동일 회원 ID의 다른 `issuer`·`subject`, 삭제된 사업장의 퇴역 기록을 명시적 거부 사례로 추가.
- **L9–10 감사** — `INSERT` 결과 `changes === 1` 필수. `RAISE(IGNORE)` 무삽입과 COMMIT 실패 각각 검증. 0건·1건 모두 동일 오류 응답, 조회 ID·세대·원문 주체 감사 저장 금지.
- **W1·W2 — 범위 의미 명확화.** `registry.mjs:277` 기준 관리자는 전체 설정 사업장 접근. 관리자 `member.sites` 축소로 범위 밖 검증 불가. 설정에서 제거된 사업장의 퇴역 기록으로 `record:null` 및 감사 `returned_count=0` 검증.
- **W3 — 응답 계약 확정.** `collectionOutage:boolean`으로 명시. `siteId`는 `isSiteId` 규칙 적용. 한글·공백 포함 사업장 ID 허용. 요청 ID와 응답 ID 대소문자까지 일치 검증. `scopeRevision` 불일치는 403 처리.
- **W4 — 지연 응답 처리 구체화.** 편집·접기·재조회 후 이전 성공·일반 오류 폐기. 동일 세션의 지연 401/403은 `onSelectionAccessError` 전달. 교체된 세션의 오류 폐기. 각각 회귀 검증 추가.
- **W4 — 표시 기준 명시.** 미래 보고 판정은 응답 `asOf` 기준. `lastReportAt:null`, `suspended:true`, `collectionOutage:true` 동시 발생 시 세 상태 누락 없이 표시. `record:null`은 미등록·삭제·범위 밖으로 단정 금지.
- 최종 규칙: siteId는 이 API의 입력값이 아니며 server/config.mjs와 /me에서 공백 아닌 문자열 전체를 허용한다. W3은 동일하게 nonblank를 확인하고 W4가 session.scope.sites에서 원문 ID를 대조한다. 한글·기호·공백 포함 ID도 유지한다. 유효 형식의 revision 불일치 403. 모순 및 범위 밖은 record:null이고 성공 감사 1행에 returned_count=0을 기록한다. W4의 기대 세대는 서버·브라우저 저장소·URL로 전송하지 않는다.
