# PRD-128 일괄 보고 확인 후속 대상 직접 선택 및 재대조 (#71 #59 #64 #101)
관리자가 본인 원작업의 후속 점검에서 현재 보이는 미완료 기기를 직접 고르고 같은 작업을 서버에서 다시 조회해 선택 당시와 달라진 근거를 구분한다. 읽기 전용. 실제 재시도·새 작업 생성·배포·개인 모드 변경 없음. 이후 재시도 시 별도 실행 직전 검증 필요.
- 기존 getWatchBatch(includeFollowUp:true)만 사용. 서버의 관리자·작성자·전체 결속·감사 검증 재사용. 기존 query/settleBatchWatch 수명과 권한 오류 처리, begin 시 결과 제거 및 취소 유지. 응답 정상이어도 원작업 불일치 시 폐기. 재조회 성공 시 최신 전체 페이지 표시, 기존 선택 비우고 선택했던 대상만 원래 순서로 대조 결과 및 기준 시각 표시. 자동 선택 금지. 필터·검색·상세 외부 선택·접기·재조회·권한 변경·오류 시 이전 선택 및 대조 결과 제거. 상세 열기 자체는 필터 아님.
- W1 client/src/components/management/batchRecheck.ts 단독. export function canRecheck(item:BatchWatchItem,row:NonNullable<BatchWatchPage["followUp"]>[number]|undefined):boolean. ID 일치, 원작업 expired/interrupted/cancelled, 현재 delayed/long-unreported/never-reported, 마지막 수신이 없거나 finishedAt 이하인 경우만. export function compareRecheck(before:BatchWatchPage,after:BatchWatchPage,ids:readonly DeviceId[]):RecheckRow[]|null. export type RecheckRow={readonly id:DeviceId;readonly changed:boolean}. 양쪽 일반 followUp 전용, 시각 역행·원작업 ID/시작/해시/권한/전체 대상 순서 ID 세대 watchId 불일치·빈/중복/부적격 원선택 거부(null). 기존 어댑터 검증 전제. 선택된 기기의 상태·종료·순번·현재 상태·마지막 시각/순번 중 하나라도 변경 시 changed. 미선택 상태 변동 허용.
- W2 client/src/components/management/BatchWatch.tsx 단독. W1, W3 연결. 기존 query와 reducer에서 선택 전용 재조회 처리. 결과 필터 변경시 선택, 비교 제거. 일반 followUp에서만 표시, standalone·builds 제외. 각 visible item 행에 W3 RecheckChoice, 목록 상단에 RecheckBar. 선택 및 결과 상태 수명 보장. 추가 POST 없음.
- W3 client/src/components/management/BatchRecheck.tsx 단독. export function RecheckChoice({id,checked,onToggle}) props id:DeviceId checked:boolean onToggle:()=>void, checkbox data-testid=batch-recheck-choice 접근성 이름에 id 포함. export function RecheckBar({count,onCheck,results,asOf}) props count:number onCheck:()=>void results:readonly RecheckRow[]|null asOf:string. .rm-batch-recheck, 버튼 data-testid=batch-recheck-run 선택수 및 빈 선택 비활성화, 선택 기준·재실행 아님 명시. results 있을 때 data-testid=batch-recheck-results role=status, 시각과 기기별 ID 및 D1 문구. CSS는 W2가 BatchWatch.tsx에서 import.
- W4 client/tests/management/batchRecheck.test.ts 단독. W1 canRecheck 및 compareRecheck 경계와 변경, 혼합, 무효, 순서 회귀 node:test.
- W5 integration/management/batch-recheck.test.mjs 단독. 실제 SQLite 기존 watchBatch followUp 연속 읽기 사이 새 보고·정지, 권한/재결속 거절, 감사 및 새 작업 미생성 회귀 검사. 서버 변경 없음.
- W6 client/management/batchRecheck.test.ts 단독. 실제 어댑터 getWatchBatch 후속 두 번, 근거 변경·오류·취소와 GET 전용 확인. 기존 테스트와 중복 최소화.
- D1 client/src/components/management/recheckLabel.ts 단독. export function recheckLabel(changed:boolean):string 변경 시 "근거 변경", 유지 시 "근거 동일".
- D2 integration/management/README.md 단독 한글 운영 설명.
- D3 client/src/components/management/batchRecheck.css 단독 KLIC .rm-batch-recheck 내부 320px 긴 ID 줄바꿈.
- D4 client/tests/management/recheckLabel.test.ts 단독 node:test D1 문구 검증.
- 메인 합성 OIDC 320px 선택·변경·취소와 읽기 전용 검증. 재시도 이력은 후속.

## 검토 반영
- W2의 각 visible item 중 canRecheck(item, followUpRow) 통과 행에만 RecheckChoice 표시한다. 부적격 행은 표시만 하고 선택 불가.
