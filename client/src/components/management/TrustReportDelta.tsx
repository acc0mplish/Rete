import { STATUS_LABELS } from "./TrustRolloutRows.tsx";
import type { TrustReportComparison } from "./trustReportComparison.ts";
import { trustKst } from "./trustRowEvidence.ts";

export function TrustReportDelta({ comparison }: { comparison: TrustReportComparison }) {
  const { before, after, newReport } = comparison;

  return (
    <div className="mgmt-trust-rollout__delta" role="status" data-testid="trust-report-delta">
      <strong>{newReport ? "새 보고 수신" : "새 보고 미확인"}</strong>
      <dl>
        {([
          ["이전 상태", before],
          ["새로 조회한 상태", after],
        ] as const).map(([label, { status, receivedAt }]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{STATUS_LABELS[status]}</dd>
            <dd>
              {receivedAt
                ? <>수신 시각 <time dateTime={receivedAt}>{trustKst(receivedAt)}</time></>
                : (status === "unreported" ? "수신 기록 없음" : "수신 시각 확인 불가")}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
