import type { FreshnessAction, PolicyFreshnessProjection } from "../../../management/policyFreshness.ts";
import "./policyFreshness.css";

const actionLabels: Record<FreshnessAction, string> = {
  allow: "Allow",
  deny: "Deny",
  approval_required: "Approval required",
  read_only: "Read only",
  time_limited: "Time limited",
};

const timingLabels = {
  missing: "Unknown",
  current: "Current",
  retained: "Expired — within 72-hour retention",
  stale: "Over 72 hours",
};

function Timestamp({ value }: { value: string | number }) {
  const iso = new Date(value).toISOString();
  return <time dateTime={iso}>{iso.replace("T", " ").slice(0, 19)} UTC</time>;
}

export function PolicyFreshness({ projection }: { projection: PolicyFreshnessProjection }) {
  const { issued, applied, expiry, revocation, risk } = projection;
  const sync = applied?.revocationSyncedAt;
  return (
    <div className="mgmt-policy-freshness" data-testid="policy-freshness">
      <h4>Policy freshness</h4>
      <dl className="mgmt-policy-freshness__fields">
        <dt>Issued</dt>
        <dd>{issued ? <>{issued.module} v{issued.version} · {actionLabels[issued.action]} · <Timestamp value={issued.issuedAt} /></> : "No current issued policy"}</dd>
        <dt>Issued policy expiry</dt>
        <dd>{issued && <><Timestamp value={issued.expiresAt} /> · </>}{timingLabels[expiry]}</dd>
        <dt>Applied report</dt>
        <dd>{applied ? <>{actionLabels[applied.action]} · <Timestamp value={applied.receivedAt} /></> : "No verified matching report"}</dd>
        <dt>Last revocation sync</dt>
        <dd>{sync != null && <><Timestamp value={sync} /> · </>}{timingLabels[revocation]}</dd>
      </dl>
      {risk && <p>Stale policy can block risky module allows (policy_denied, 4).</p>}
      {(expiry === "stale" || revocation === "stale") &&
        <p>Existing denies and constraints are retained by the stale policy rule.</p>}
    </div>
  );
}
