# PRD-291 장기 미보고 기기 경과 시간별 선별 (#58 #72)
관리자가 설치본 일괄 대조에서 보고가 장시간 도착하지 않은 기기를 마지막 수신 경과 구간으로 나눠 살핀다. 기존 15분 초과 판정은 유지한다. 서버가 반환한 행별 시각만 사용하고 네트워크 원인·복구를 단정하지 않는다. 개인 모드·API 불변.
- W1 client/src/components/management/assetHealth.ts만. export type ReportAge = "under-hour" | "under-day" | "day-plus"; export function reportAge(row:AssetReadRow): ReportAge|null. assetHealth가 long-unreported인 활성 기기만, 각 asOf 기준 15분 초과~1시간 미만, 1시간 이상~24시간 미만, 24시간 이상. export const reportAgeLabels 한글 각각 '15분 초과 1시간 미만','1시간 이상 24시간 미만','24시간 이상'. export function reportAgeCounts(rows:readonly AssetReadRow[],site:string):Record<ReportAge,number> 전체 또는 지정 사업장 기준. 서버 시각 외 현재 시계 사용 금지.
- W2 같은 폴더 AssetBatchPanel.tsx만. age 상태 ReportAge 또는 all, 기본 all. AssetHealthFilters에 age, onAge 전달. 기존 health가 long-unreported일 때만 age 적용. health 변경 및 공통 초기화 시 all, 새 결과 초기화. 다른 조건과 교집합, exceptionKey 포함. 각 장기 미보고 행에서만 data-testid=asset-batch-age-row에 경과 구간명 표시. 전체 집계 유지.
- W3 client/tests/management/assetHealthView.test.ts만. 기존 SSR에서 health=long-unreported일 때만 경과 select와 집계·선택값·사업장 범위·문구 확인. 기존 테스트 유지. 기존 props로도 기본 all 표시. 원본 assertion 실패.
- W4 client/src/components/management/AssetHealthFilters.tsx 및 assetEvidence.css만. optional props age?:ReportAge|"all", onAge?:(value:ReportAge|"all")=>void. health===long-unreported일 때만 '마지막 수신 후 경과' select data-testid=asset-batch-age. all과 세 구간 각각 라벨과 (N건). 집계는 선택 사업장 기준, 다른 조건 제외. 행별 조회 기준 시각이며 실시간 경과나 장애 원인 아님을 안내. KLIC 기존 스타일·320px 유지.
- W5 client/tests/management/assetReportAge.test.ts 신규만. W1 경계 밀리초, 정지·장애·미수신·미래·누락·비활성 제외, 행별 시각 및 사업장 구분과 원본 불변 확인.
- W6 integration/management/README.md만. 사용법과 시간 기준, 상호 필터·초기화, 실제 장애 판정 한계.
단계 A W3 단독. 메인 원본 실패 후 나머지 병렬 배정. 합성 OIDC 320px에서 100개 자산과 세 구간별 선별, 추가 요청·감사 없음 및 초기화 확인. 독립 검토 후 통합.
