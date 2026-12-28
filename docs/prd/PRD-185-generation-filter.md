# PRD-185 · 등록 세대가 달라진 설치본 찾기

#56 #58 #64 · 조직 관리자가 교체·재편입 후 기존 자산표의 기대 세대와 등록부가 다른 기기 중 수신 기록이 남은 기기를 찾는다. 결과는 교체 후 정상 작동·이전 키 폐기·현장 회수의 증명이 아니다. 개인 모드와 조회자 접근, 서버 응답 형식, 권한은 유지한다.

- W1 integration/management/registry/asset-lookup.mjs 단독. 단건도 일괄 조회와 같은 감사 저장 검증을 사용한다. 조회 범위 확인 후 같은 트랜잭션에서 정확히 한 행씩 기록하고 SQLite total_changes 차이와 행별 조직·주체·시각·반환 수를 다시 확인한다. 누락·추가·변조·저장 실패 시 롤백, 503 unavailable. 기존 권한·쿼리 오류 유지. 새 API와 로그 없음.
- W2 integration/management/asset-lookup.test.mjs 단독. 합성 SQLite에서 단건 무시·삭제·변조·추가 쓰기·실패 시 503 및 원상복구, 정상 재시도와 조회 불가 반환 수 0 검증. 기존 접근 제한 보존.
- W3 client/src/components/management/assetBatchInput.ts 단독. export const generationFilters = ["all","match","mismatch","higher","lower","unknown","omitted"] as const 및 GenerationFilter 타입, export function matchesGeneration(record:AssetRecord|null,expected:number|null,filter:GenerationFilter):boolean. compareAssetGeneration 재사용. higher는 등록 세대가 기대보다 큼, lower는 작음. 퇴역도 비교 가능. 미입력·비교 불가 구분.
- W4 client/src/components/management/AssetBatchPanel.tsx 단독. generation 상태 기본 all, matchesGeneration을 기존 사건·보고 근거와 교집합 적용. 전체 기준 요약 유지. AssetEvidenceFilters에 generation과 onGeneration 필수 전달. 불일치 행에 등록 세대가 기대보다 높음 또는 낮음 명시. 필터 변경으로 조회·쓰기 없음.
- W5 client/src/components/management/AssetEvidenceFilters.tsx 및 client/tests/management/assetEvidenceView.test.ts 단독. 필수 props generation:GenerationFilter, onGeneration:(value:GenerationFilter)=>void. 기존 KLIC 스타일로 '세대 대조' select data-testid asset-batch-generation. generationFilters 순서로 전체·일치·불일치·등록 세대가 높음·등록 세대가 낮음·비교 불가·기대 세대 미입력. 기존 초기화에서 함께 해제. 허용 목록 외 입력 무시. 기존 안내 유지 및 세대 대조로 이전 키 폐기를 확인할 수 없음을 안내. SSR 검사 포함.
- W6 client/tests/management/assetGenerationFilter.test.ts 단독. W3 공개 함수 회귀. 활성·퇴역·설치 예정·누락·미입력·안전 정수·정지 및 장애, 기존 보고 조건과 교집합.
- 메인 합성 OIDC HTTPS Chrome 320px, 세대 불일치와 실제 보고 교집합, 추가 요청 없음·초기화, 단건 감사 저장 실패 확인. 실제 기기 교체·해제 및 조직 신뢰 회전은 별도다.
