import type { GroupPolicyCounts, PolicyReport } from "./contracts.ts";
import { groupPolicyFilter } from "./groupPolicyFilter.ts";
import { groupPolicyLabels } from "./groupPolicyLabels.ts";
import "./groupPolicySummary.css";

const modules = [
  ["terminal", "터미널"],
  ["clipboard", "클립보드"],
] as const;
const statuses = ["same", "different", "unknown"] as const;
const formatCount = new Intl.NumberFormat("ko-KR");

export function GroupPolicySummary({ counts, onBrowse }: {
  counts: GroupPolicyCounts;
  onBrowse?: (report: PolicyReport) => void;
}) {
  return <div className="rm-group-policy" data-testid="group-policy-summary">
    {modules.map(([module, label]) => <div key={module}>
      <strong>{label}</strong>
      <dl aria-label={label}>
        {statuses.map(status => {
          const count = counts[module][status];
          const countLabel = `${formatCount.format(count)}대`;
          const statusLabel = groupPolicyLabels[status];
          return <div key={status}>
            <dt>{statusLabel}</dt>
            <dd>{onBrowse && count > 0
              ? <button type="button" className="rm-policy-count" data-testid="group-policy-browse"
                aria-label={`${label} ${statusLabel} ${countLabel} 기기 보기`}
                onClick={() => onBrowse(groupPolicyFilter(module, status))}>{countLabel}</button>
              : countLabel}</dd>
          </div>;
        })}
      </dl>
    </div>)}
  </div>;
}
