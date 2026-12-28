# PRD-157 · 일괄 대조에서 등록 사건과 보고 수신 확인 (#101, #58, #59)

조직 관리자가 현장 목록 최대 20건에서 교체·재편입·퇴역을 구분하고 보고 기록을 대조한다. 격리된 콘솔의 기존 일괄 응답만 사용한다. 추가 통신·저장·권한·감사·개인 기능 변경 없음.

- 기존 전체 집계·기대 세대 로컬 대조·행 순서와 경고를 보존한다. 활성은 마지막 등록 사건과 recordedAt, 마지막 보고 수신 lastReportAt(없으면 수신 기록 없음), 퇴역은 retiredAt을 UTC time 요소로 표시한다. 조회 기준보다 늦은 시각은 필드별 경고한다. 설치 예정·기록 없음에는 사건·보고를 붙이지 않는다. 중단·수집 장애와 수신 기록은 공존할 수 있고 수신만으로 현재 온라인·작업 실행·교체 후 수신 여부를 단정하지 않는다.
- 등록 조건과 보고 조건의 교집합으로 현재 결과만 좁힌다. 전체 N건 중 M건, 0건 안내와 필터 초기화 제공. 입력 수정·재조회·닫기·세션 변경 시 초기화한다. 필터는 폼과 live region 바깥, 상태 변경은 짧게 알린다. KLIC 320px 키보드 대응.
- 병렬 소유권 client/src/components/management/ 기준
  - W1 assetEvidence.ts export const eventOptions = ["all","registered","baseline","moved","replaced","reactivated","retired","planned","missing"] as const, reportOptions = ["all","received","none","suspended","outage","future"] as const. export type EventOption, ReportOption. export function matchesAssetEvidence(record:AssetRecord|null,asOf:string,event:EventOption,report:ReportOption):boolean. all 외 보고 조건은 활성만, received는 lastReportAt 존재(미래 포함), none은 null, future는 수신 시각이 asOf 초과. export function afterSnapshot(value:string,asOf:string):boolean. 재사용 순수 함수.
  - W2 AssetEvidence.tsx named export AssetEvidence({record,asOf}) 필수 AssetRecord|null,string. 기존 행 dl 안에 넣을 dt/dd fragment만 반환. W1 afterSnapshot, D1 eventLabels 사용. 이름·ID 중복 노출 금지.
  - W3 AssetBatchPanel.tsx 통합. BatchResults 내부 두 useState, 기존 전체 summary 유지, W4 다음에 필터된 행만 렌더, dl에 W2. 기존 외부 status에서 결과 분리. 빈 목록 ul 생략. 리셋 요건 준수.
  - W4 AssetEvidenceFilters.tsx named export AssetEvidenceFilters({event,report,onEvent,onReport,total,shown}) 필수 EventOption,ReportOption,각 값 콜백,number,number. W1 옵션과 D1 eventLabels/reportLabels 사용. div.rm-asset-evidence 안에 label과 select 2개 data-testid asset-batch-event, asset-batch-report, type=button asset-batch-reset, role=status asset-batch-visible. 수신 근거 한계 안내. ./assetEvidence.css import.
  - W5 client/tests/management/assetEvidence.test.ts W1 조합·UTC 경계·중첩 node:test.
  - W6 client/tests/management/assetEvidenceView.test.ts Vite SSR W2 W4 양쪽, 시간·경고·비활성·0건·컨트롤 검증. vite.ssrLoadModule 결과 typeof로 캐스트.
  - D1 assetEvidenceLabels.ts eventLabels와 reportLabels, D2 assetEvidence.css.
- 메인 검증은 실제 로컬 OIDC·mTLS, 장애·정지·퇴역·교체, 무통신 필터와 초기화, 타입·회귀 및 독립 검토 2건.
