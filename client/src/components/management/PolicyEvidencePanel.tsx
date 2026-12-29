import { useId } from "react";
import type { Ref } from "react";
import { visiblePolicyFreshness, type PolicyFreshnessProjection, type PolicyFreshnessScope } from "../../../management/policyFreshness.ts";
import { PolicyFreshness } from "./PolicyFreshness.tsx";
import { PolicyReceiptTime } from "./PolicyHistory.tsx";
import type { PolicyAction, PolicyEvidence, PolicyModule } from "./contracts.ts";

const modules: readonly { id: PolicyModule; label: string }[] = [
  { id: "terminal", label: "터미널" },
  { id: "clipboard.text-image", label: "텍스트·이미지 클립보드" },
];

const actionLabels: Record<PolicyAction, string> = {
  allow: "허용",
  approval_required: "승인 필요",
  deny: "거부",
};

export function PolicyEvidencePanel({ evidence, parseTimestamp, headingRef, freshness }: {
  evidence: PolicyEvidence;
  freshness?: {
    projection: PolicyFreshnessProjection | null;
    scope: PolicyFreshnessScope;
    lastReportAt: string | null;
  };
  headingRef?: Ref<HTMLHeadingElement>;
  parseTimestamp: (value: string) => number;
}) {
  const headingId = useId();
  const projection = freshness && visiblePolicyFreshness(freshness.projection, freshness.scope, freshness.lastReportAt);

  return (
    <section className="mgmt-detail__section mgmt-detail__policy-evidence"
      data-testid="policy-evidence" aria-labelledby={headingId}>
      <h3 id={headingId} ref={headingRef} tabIndex={headingRef ? -1 : undefined}>정책 보고 근거</h3>
      <p className="mgmt-detail__muted">
        기기가 보고한 설정입니다. 실제 정책 집행이나 기능 실행 권한을 보장하지 않습니다.
      </p>
      {modules.map(({ id, label }) => {
        const entry = evidence[id];
        return (
          <div className="mgmt-detail__policy-module" key={id}>
            <h4>{label}</h4>
            {entry === null ? <p className="mgmt-detail__muted">미확인</p> : (
              <dl className="mgmt-detail__fields">
                <dt>로컬 설정</dt><dd>{actionLabels[entry.local]}</dd>
                <dt>유효 설정</dt><dd>{actionLabels[entry.effective]}</dd>
                <dt>정책 버전</dt><dd>{entry.version}</dd>
                <dt>서버 수신 시각</dt>
                <dd><PolicyReceiptTime receivedAt={entry.receivedAt} instant={parseTimestamp(entry.receivedAt)} /></dd>
              </dl>
            )}
          </div>
        );
      })}
      {projection && <PolicyFreshness projection={projection} />}
    </section>
  );
}
