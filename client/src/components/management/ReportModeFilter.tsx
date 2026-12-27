import { REPORT_MODE_LABELS } from "./filterLabels.ts";
import type { ClientFilters, ClientPage, ReportMode } from "./contracts.ts";

const numbers = new Intl.NumberFormat("ko-KR");

export function ReportModeFilter({ value, counts, onChange }: {
  readonly value: ClientFilters["reportMode"];
  readonly counts: ClientPage["reportModeCounts"];
  readonly onChange: (mode: ReportMode | null) => void;
}) {
  return (
    <select aria-label="관리 보고" data-testid="report-mode-filter" value={value ?? ""}
      onChange={event => {
        const mode = event.currentTarget.value;
        onChange(mode === "accepting" || mode === "suspended" ? mode : null);
      }}>
      <option value="">관리 보고 전체{counts && ` (${numbers.format(counts.accepting + counts.suspended)}대)`}</option>
      <option value="accepting">{REPORT_MODE_LABELS.accepting}{counts && ` (${numbers.format(counts.accepting)}대)`}</option>
      <option value="suspended">{REPORT_MODE_LABELS.suspended}{counts && ` (${numbers.format(counts.suspended)}대)`}</option>
    </select>
  );
}
