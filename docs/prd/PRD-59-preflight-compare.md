# PRD-59 현장 조치 전후의 설치 점검 대조 (#62 #66 #67 #68 #69 #101)

관리자가 기기 상세에서 기준 보고 하나를 직접 선택하고 현장 조치가 끝난 뒤 서버가 수락한 새 보고를 다시 읽어 바뀐 점검 항목만 본다. 현재 화면을 연 동안만 기준을 메모리에 둔다. PRD-21의 최신 보고만 보관하는 서버 정책을 유지한다. 브라우저 저장·로그·자동 수집·권한 변경·원격 명령·개인 모드 변경 없음. 설치·접속·복구 성공이나 변경 원인을 단정하지 않는다.

## 계약 및 분배

- W1 client/src/components/management/preflightCompare.ts 단독. export interface CheckSnapshot {id:string;siteId:string;generation:number;revision:string;sequence:number;os:DeviceRecord["os"];preflight:PlatformPreflight}. export function checkSnapshot(device:DeviceRecord): CheckSnapshot|null. 정상 보고, collectionOutage null, 정지 아님, reportControl.id 일치·generation 양의 안전 정수·revision 64 소문자 hex·suspended=false, 최신 recentReports[0]의 sequence 양의 안전 정수, 시각·OS·버전이 lastReportAt·os·version과 일치. preflight.receivedAt 같은 정확한 UTC ISO ms. OS별 기존 유효 필드와 값·조합 검증. 비교용 최소 필드만 복사. 서버 보고 시각을 기준으로 사용하며 브라우저 시계로 서버 신선도를 재판정하지 않는다.
- W1 export function compareChecks(base:CheckSnapshot,current:CheckSnapshot|null): {kind:"invalid"|"waiting"|"same"|"changed";changes:readonly {field:string;before:string;after:string}[]}. 기기·사업장·세대·reportControl revision·OS 변경, 누락, 순번 역행, 수신 시각 역행, 같은 순번에 내용 또는 수신 시각 불일치 시 invalid. 같은 보고 waiting. 새 순번이면 동일 시각도 허용. receivedAt 제외 공통 arch·requiredMiB·space, Windows install/service/tray/session, macOS screen/input, Linux session/capture/input 순으로 달라진 항목만 반환. field는 영문 키, before/after는 한글 표시용 문자열(아키텍처와 MiB 포함). 새 순번에 차이가 없으면 same. 별칭·담당자 및 전체 기기 객체 저장 금지.
- W2 client/tests/management/preflightCompare.test.ts 순수 검사 단독. 세 OS, 기준 복사·동일 시각·중복·역행·다른 결속/세대/정지·누락·잘못된 조합·시각 불일치와 표시값 검증.
- W3 client/src/components/management/{contracts.ts,ManagementShell.tsx,DeviceDetail.tsx,PreflightCompare.tsx,preflightCompare.css} 단독. DeviceDetailProps.canComparePreflight?:boolean 추가. 기존 preflightAvailable(관리자·라이브·지원)로만 true, DetailOverlay로 전달. DeviceDetail의 기존 PlatformChecks 바로 다음에 <PreflightCompare device={device} refreshing={refreshing} onRefresh={onRetry} />. 같은 화면 재조회 중에는 기준 유지하되 이전 비교 결과 숨김 및 조작 금지. 조회 실패·기준 무효·닫기·권한/세션/기기 교체 시 폐기, 무효 뒤 이전 값 부활 금지. 명시적 기준 설정, 기존 상세 GET 재조회, 기준 해제. 대기·동일·변경·무효와 두 시각 및 순번 구분. KLIC 계층·390px. data-testid=preflight-baseline, preflight-recheck, preflight-clear, preflight-comparison, preflight-change(항목마다). 기준 없는 부적격 기기에는 버튼 없음. 구체 필드명 한글 표시.
- W4 client/tests/management/preflightCompareView.test.ts 단독. 실제 PreflightCompare SSR(위 props) 및 DeviceDetail 기본 비활성화와 명시 허용·부적격·새로고침 검증. 기존 테스트 수정 금지.
- 메인 합성 OIDC mTLS Chrome에서 Windows·macOS·Linux 변경 대조, 재조회 GET만, 동일 보고 대기, 누락·재진입 폐기, 조회자 차단 확인. 관리 테스트·타입 및 독립 SHA 검토 2건.

## 독립 검토 반영

- **W1 증거 일관성** — `CheckSnapshot`에 `version` 추가. 동일 순번에서 버전 변경 시 `invalid`. 새 순번의 버전 변경은 허용하되 점검 차이에서 제외.
- **W1 결속 검증** — `enrollment` 존재 시 `enrollment.generation === reportControl.generation` 필수. 불일치 시 기준 생성·유지 금지. 기존 선택 필드 호환성 유지.
- **W3 세션 경계** — `canComparePreflight={preflightAvailable && !checking}` 적용. `useLoad`는 세션 재검증 중에도 기존 상세를 유지하므로 일반 상세 재조회와 구분해 기준 폐기. 동일 계정·권한 재인증 후에도 부활 금지.
- **W4·메인 검증** — SSR 외 실제 상태 전이 검증 추가. 세션 재검증, 정지 후 재개로 revision 변경, 조회 실패 후 복구, 동일 순번 버전 불일치에서 기준 폐기 확인.
- **W1 · 계약** `CheckSnapshot`에 `version:string` 추가. 같은 순번에서 버전만 달라져도 `invalid`. 새 순번의 버전 변경은 비교 항목에서 제외.
- **W1·W2 · 검증** `integration/management/registry/preflight.mjs`의 `validPreflight`와 동일한 검증 명시. `receivedAt` 제외 정확한 키 집합, `requiredMiB` 1~1048576 안전 정수, Windows·Linux 조합 및 추가 필드 거부 테스트.
- **W3 · UI** `PreflightCompare`를 기존 `{device.preflight && (…)}` 바깥에 배치. 점검 누락 시에도 기준 폐기와 무효 안내 가능해야 함.
- **W4·메인 · 상태 전이** SSR만으로 기준 유지·폐기 검증 불가. Chrome 검증에 조회 지연 중 결과 숨김·조작 차단, `503` 후 재시도, 정지·재개 후 revision 변경, 권한 회수 후 복원, 명시적 기준 해제, 새 순번 `same` 추가. 폐기된 기준의 부활 여부까지 확인.
- 메인은 Chrome 상태 전이를 담당한다. W4 SSR은 본문 지정 범위. W3 PreflightCompare named export 사용. 적격 기기에 기준이 없으면 preflight-baseline 활성화, 부적격·재조회 중 활성화 금지, 기준이 있을 때 preflight-recheck, preflight-clear 사용. preflight-comparison에 data-state=waiting|changed|same|invalid 부여. field는 한글 표시하되 preflight-change 행에는 data-field 원래 키 사용. W1과 W2 영문 키 순서와 한글 의미를 검증하고 임의 문구 일치를 강제하지 않는다.
