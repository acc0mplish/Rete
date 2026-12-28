import type { GroupPolicyCounts } from "./contracts.ts";
import { groupPolicyLabels } from "./groupPolicyLabels.ts";
import "./groupPolicySummary.css";

const modules = [
  ["terminal", "터미널"],
  ["clipboard", "클립보드"],
] as const;
const statuses = ["same", "different", "unknown"] as const;
const formatCount = new Intl.NumberFormat("ko-KR");

export function GroupPolicySummary({ counts }: { counts: GroupPolicyCounts }) {
  return <div className="rm-group-policy" data-testid="group-policy-summary">
    {modules.map(([module, label]) => <div key={module}>
      <strong>{label}</strong>
      <dl aria-label={label}>
        {statuses.map(status => <div key={status}>
          <dt>{groupPolicyLabels[status]}</dt>
          <dd>{formatCount.format(counts[module][status])}대</dd>
        </div>)}
      </dl>
    </div>)}
  </div>;
}
