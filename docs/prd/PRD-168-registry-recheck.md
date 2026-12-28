# PRD-168 · 등록 대기 목록에서 현재 등록부 대조 (#57 #58 #101)
설치 예정·첫 보고 대기·보고 정지 행에서 관리자가 ID를 옮겨 적지 않고 현재 등록부를 확인한다. 목록 스냅샷과 새 조회를 구분한다. 조회로 등록·소유권·승인 효력·정상 작동을 확정하지 않는다. 실제 등록·세대 변경·보고·접속·개인 모드·서버/API 변경 없음.
- 사용자가 누른 한 행만 기존 getAssetLookup으로 조회한다. 기존 readAssetLookup의 권한 오류 처리와 scopeRevision 검증을 보존한다. 응답 ID 및 사업장 원문이 행과 같아야 한다. 권한 내 다른 사업장이라도 표시하지 않고 일반 오류와 재시도만 노출. null 기록은 확인 불가. 비교는 상태와 세대만 사용, 이름·시각·승인·장애로 병합 금지.
- 관리자 및 조직 권한, session.scope.sites 내 공백 아닌 사업장, 기존 형식 ID, 지원 메서드와 유효한 단계·세대 조합 필요. 조회는 적용된 목록에서만 가능. 다른 행·승인 이력·검토·예외·편집·페이지·세션 전환·닫기 때 결과 제거. 기존 KLIC 컴포넌트, 키보드 및 320px 지원.
- 소유권 client/src/components/management 기준
  - W1 registryRecheck.ts 신규. export canRecheckRegistry(inventory:Pick<Inventory,"getAssetLookup">,session:ManagementSession,row:OnboardingItem):boolean 및 compareRegistry(row:OnboardingItem,data:AssetLookup):"invalid"|"unknown"|"changed"|"same". invalid ID·사업장 불일치 및 행 단계/세대 오류. null unknown. planned/null은 planned만 same. awaiting은 active 동일 세대 미정지·보고 없음, suspended는 active 동일 세대 정지일 때만 same. 기타 changed.
  - W2 RegistryRecheckResult.tsx 신규 named export RegistryRecheckResult({row,data}:{row:OnboardingItem;data:AssetLookup}). W1 invalid는 일반 오류만. 나머지 data-testid registry-comparison 안에 '단계·세대 일치' 또는 '등록 상태 변경' 또는 '대조 불가', 새 조회가 기존 목록을 갱신하지 않으며 등록 권한을 부여하지 않음을 안내. changed는 목록 다시 적용 안내. 기존 AssetLookupResult data 및 expected=row.generation 재사용.
  - W3 RegistryRecheck.tsx 신규 named export RegistryRecheck({inventory,session,onAccessError,row,open,onToggle}) 타입 Pick<Inventory,"getAssetLookup">, ManagementSession, (error:InventoryError)=>void, OnboardingItem, boolean, ()=>void. W1 canRecheckRegistry, W2 사용. type button org-button data-testid registry-recheck-toggle, aria-expanded·controls, 펼쳤을 때만 조회 컴포넌트 마운트. 조직·주체·scopeRevision·행 ID·사업장·세대·단계 기준 key. 기존 readAssetLookup 재사용, 취소 및 늦은 결과 무시, 조회 중 안내, 일반 오류 role=alert 및 재시도 data-testid registry-recheck-retry. invalid도 동일 처리. 닫으면 재조회 전 결과 제거.
  - W4 OnboardingQueue.tsx 와 useOnboardingQueue.ts. OnboardingReader에 getAssetLookup 추가. selection에 registry 추가, audit와 상호 전환 허용하고 review/exception 열리면 조회 버튼 모두 숨김. W3를 PlannedAudit 옆에 연결. 기존 selection 해제 보존. 세션 교체 시 조직·주체·scopeRevision 키로 OnboardingList 재설정.
  - W5 client/tests/management/registryRecheck.test.ts 신규 W1 합성 경계 테스트. 단계별 일치·변경, 다른 사이트, ID, 미지원·권한, 세대 및 정지·첫 보고 구분.
  - W6 client/tests/management/registryRecheckView.test.ts 신규 Vite SSR W2·W3 테스트. 다른 사업장·ID 정보 비노출, 상태와 기대 세대, 열기 전 조회 없음, 권한 차단. vite.ssrLoadModule 결과 typeof 캐스트.
메인은 합성 OIDC와 Chrome 320px 실제 조회·잘못된 사업장 응답·전환 및 재시도·권한 분리, 관리 콘솔 테스트와 타입 검증 담당.

## 검토 반영 (우선)
- W4 ManagementShell.tsx도 단독 소유. OnboardingQueue에 선택적 onAssetAccessError 전달, OnboardingList에서 이 콜백이 있을 때만 W3를 렌더링하고 W3의 onAccessError에는 이 콜백만 전달. 기존 승인·목록은 onSelectionAccessError 유지. 동일 범위 재로그인/갱신 뒤 이전 401·403 차단을 피하고 같은 세션 취소 요청의 권한 오류는 유지. 기존 정지 안내 및 단계는 목록 조회 당시임을 표시.
- W2 AssetLookup.tsx도 단독 소유. AssetLookupResult의 active이며 suspended이고 lastReportAt null인 경우 마지막 보고를 '보고 수신 이력 없음'으로 표시. 보고 정지 경고 보존, 미정지이면 첫 보고 대기 유지.
- W6 client/tests/management/assetLookup.test.ts도 단독 소유. 기존 정지+null 테스트는 새 표기와 첫 보고 대기 부재를 검증하고, 별도의 미정지+null에서 첫 보고 대기 검증 추가.
