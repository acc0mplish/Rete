import { useId } from "react";
import { VERSION_STATES, VERSION_STATE_LABELS } from "./contracts.ts";
import type { ClientFilters, ManagementHomeProps, PolicyReport, VersionState } from "./contracts.ts";
import { POLICY_REPORT_LABELS } from "./PolicyReportFilter.tsx";
import "./groupVersionReview.css";

const numbers = new Intl.NumberFormat("ko-KR");

export function groupVersionFilters(filters: ClientFilters, versionState: VersionState | null): ClientFilters {
  return { ...filters, versionState, status: null };
}

export function GroupVersionReview({ groupLabel, policyReport, counts, filters, onFiltersChange }: {
  readonly groupLabel: string;
  readonly policyReport: PolicyReport;
  readonly counts: Readonly<Record<VersionState, number>>;
} & Pick<ManagementHomeProps, "filters" | "onFiltersChange">) {
  const headingId = useId();
  return (
    <section className="rm-group-version-review" aria-labelledby={headingId} data-testid="group-version-review">
      <h2 id={headingId}>그룹 목표 버전 점검</h2>
      <p><strong>{groupLabel}</strong> · {POLICY_REPORT_LABELS[policyReport]}</p>
      <p className="rm-list-secondary">
        나머지 검색 조건은 유지하고, 보고 상태와 버전 상태 필터를 적용하기 전 전체 페이지를 집계합니다.
        상태를 선택하면 보고 상태 필터가 해제됩니다.
      </p>
      <ul>
        {VERSION_STATES.map(state => (
          <li key={state}>
            <button type="button" data-testid={`group-version-${state}`} disabled={counts[state] === 0}
              aria-pressed={filters.versionState === state}
              onClick={() => onFiltersChange(groupVersionFilters(filters, state))}>
              {VERSION_STATE_LABELS[state]} {numbers.format(counts[state])}대
            </button>
          </li>
        ))}
      </ul>
      <button type="button" data-testid="group-version-reset"
        disabled={filters.versionState == null && filters.status == null}
        onClick={() => onFiltersChange(groupVersionFilters(filters, null))}>
        버전·보고 상태 초기화
      </button>
    </section>
  );
}
