import { useId } from "react";
import { POLICY_REPORTS } from "./contracts.ts";
import type { PolicyReport } from "./contracts.ts";

export const POLICY_REPORT_LABELS: Readonly<Record<PolicyReport, string>> = {
  "terminal:allow": "터미널 · 허용",
  "terminal:approval_required": "터미널 · 승인 필요",
  "terminal:deny": "터미널 · 차단",
  "terminal:unknown": "터미널 · 미확인",
  "clipboard.text-image:allow": "클립보드 · 허용",
  "clipboard.text-image:approval_required": "클립보드 · 승인 필요",
  "clipboard.text-image:deny": "클립보드 · 차단",
  "clipboard.text-image:unknown": "클립보드 · 미확인",
};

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
      미확인은 현재 유효한 보고값을 확인할 수 없는 상태입니다.
    </span>
  </>;
}
