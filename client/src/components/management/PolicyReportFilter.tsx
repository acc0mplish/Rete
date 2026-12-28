import { POLICY_REPORT_LABELS } from "./filterLabels.ts";
import { useId } from "react";
import { isPolicyComparison, POLICY_REPORTS } from "./contracts.ts";
import type { PolicyReport } from "./contracts.ts";

export { POLICY_REPORT_LABELS } from "./filterLabels.ts";

export function PolicyReportFilter({ value, onChange }: {
  readonly value?: PolicyReport | null;
  readonly onChange: (value: PolicyReport | null) => void;
}) {
  const descriptionId = useId();
  return <>
    <select aria-label="보고된 정책" aria-describedby={descriptionId} data-testid="policy-report-filter"
      value={value ?? ""} onChange={event => {
        const selected = event.currentTarget.value;
        onChange(POLICY_REPORTS.find(report => report === selected) ?? null);
      }}>
      <option value="">전체 정책 보고</option>
      {POLICY_REPORTS.map(report => <option key={report} value={report}>{POLICY_REPORT_LABELS[report]}</option>)}
    </select>
    <span id={descriptionId} className="rm-list-secondary">
      터미널과 클립보드(텍스트·이미지)의 기기 보고값입니다. 정책 발행·집행을 증명하지 않습니다.
      {isPolicyComparison(value)
        ? " 목록을 조회할 때 현재 보고를 다시 대조하므로 앞서 본 집계와 대수가 달라질 수 있습니다. 정상 최신 수락 보고의 로컬값과 유효값을 대조할 수 없으면 대조 미확인으로 표시합니다."
        : " 미확인은 현재 유효한 보고값을 확인할 수 없는 상태입니다."}
      {value?.endsWith(":lower") && " 직전 보고보다 버전이 낮으면 유효값이 같아도 포함합니다."}
      {value?.endsWith(":changed") && " 직전 보고와 버전은 같고 유효값만 달라졌습니다."}
      {value?.endsWith(":incomparable") && " 보고 부족·값 누락·순번 단절·수신 시각 역전 등으로 비교할 수 없습니다."}
    </span>
  </>;
}
