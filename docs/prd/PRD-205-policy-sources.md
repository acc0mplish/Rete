# PRD-205 · 기기별 정책 초안의 결정 출처와 로컬 거부 대조

#65 #60 · 관리자 터미널·클립보드 정책 미리보기에서 거부 > 승인 필요 > 허용 순서로 초안 예상값을 결정한 모든 출처를 확인한다. 로컬 거부 보고가 있으나 초안이 허용 또는 승인 필요인 대상을 따로 찾는다. 현재 보고와 초안을 분리하고 실제 집행·실행 가능 여부·원인으로 단정하지 않는다. 기존 검증된 응답만 사용한다. 발행·저장·권한 변경·추가 요청·개인 모드 변경 없음.

- W1 client/src/components/management/policyRuleSources.ts 단독. export type RuleSource="organization"|"group"|"device". export type SourceFilter="all"|RuleSource|"multiple"|"localDeny". export function ruleSources(item:PolicyPreviewItem):RuleSource[] 유효한 초안의 proposed와 일치한 비어 있지 않은 모든 규칙을 조직·그룹·기기 순서로 반환. export function localDenialGap(item:PolicyPreviewItem):boolean observation 존재·local deny·proposed가 allow 또는 approval_required일 때만 true. export function matchesRuleSource(item:PolicyPreviewItem,filter:SourceFilter):boolean. multiple은 출처 2개 이상, localDeny는 위 조건. 기존 conflict와 독립.
- W2 같은 폴더 PolicyRuleSources.tsx 단독. export function PolicyRuleSourceFields({item}:{item:PolicyPreviewItem}) dl 하위 dt/dd. data-testid policy-sources에 결정 출처 한글 조직·그룹·기기 모두 표시. localDenialGap일 때만 추가 dd data-testid policy-local-gap 에 로컬 거부와 초안 차이 안내. export function PolicySourceFilter({items,value,onChange}) items readonly PolicyPreviewItem[], value SourceFilter, onChange:(value:SourceFilter)=>void. 기존 rm-policy-results-filter label과 select data-testid policy-source-filter. 값 all,organization,group,device,multiple,localDeny. 초안 우선순위, 여러 출처 동시 가능, 전체에서 로컬 거부 차이 N대와 판단 한계 한글 명시. 기존 KLIC 사용.
- W3 PolicyPreviewResults.tsx 단독. W2 필터를 기존 결과 필터 다음, 행별 필드를 충돌 바로 뒤에 삽입. W1 필터와 기존 결과 필터 교집합·선택 순서 유지. 새 preview로 둘 다 all 초기화. 요약은 전체 기준. 기존 export와 불일치 결과 차단 유지.
- W4 client/tests/management/policyRuleSources.test.ts 단독. W1 조직·그룹·기기 전체 조합, 동일 우선순위, 충돌과 동률, 로컬 거부·미보고·보고 유효값 차이 검증.
- W5 client/tests/management/policyPreviewResults.test.ts 단독. 기존 select 1개 계약을 2개로 갱신하고 실제 결과 뷰에서 옵션과 행별 출처·로컬 거부 차이·미보고·불일치 차단 검증. 기존 다른 검증 보존.
- W6 client/tests/management/policyRuleSourcesView.test.ts 및 integration/management/README.md. Vite SSR W2 한글과 집계·출처 복수·로컬 보고 부재·선택 유지·읽기 전용 확인. 기존 미리보기 동작과 한계 문서화.
- 메인 합성 OIDC mTLS Chrome 320px 두 모듈·동률·필터 교집합·재조회 초기화·추가 요청 없음 및 조회자 격리 검증.
