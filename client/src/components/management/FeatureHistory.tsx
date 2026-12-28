import { useId } from "react";
import type { ComponentType } from "react";
import type { FeatureHistoryEntry, FeatureId, RecentReport, ReportedFeatureStatus } from "./contracts.ts";

const features: readonly [FeatureId, string][] = [
  ["terminal", "터미널"],
  ["clipboard.text-image", "텍스트·이미지 클립보드"],
  ["core.host", "호스트"],
];

export const reportedFeatureLabels: Record<ReportedFeatureStatus, string> = {
  available: "사용 가능으로 보고됨",
  "not-included": "빌드 미포함",
  "policy-blocked": "정책 차단",
  "permission-required": "현장 권한 필요",
  "not-applicable": "해당 없음",
};

export function FeatureHistory({ history, reports, canCompare, Timestamp }: {
  history: readonly FeatureHistoryEntry[];
  reports: readonly RecentReport[];
  canCompare: (after: RecentReport, before: RecentReport) => boolean;
  Timestamp: ComponentType<{ value: string }>;
}) {
  const headingId = useId();
  const modulesBySequence = new Map(history.map(({ sequence, modules }) => [sequence, modules]));
  const recent = reports.slice(0, 20);
  const [latest, previous] = recent;
  const adjacentCount = Math.max(0, recent.length - 1);

  return (
    <section className="mgmt-detail__section" data-testid="feature-history" aria-labelledby={headingId}>
      <h3 id={headingId}>최근 보고의 기능 상태 변경</h3>
      <p className="mgmt-detail__muted">서버가 수락한 최신 20건까지의 보고 상태를 비교합니다.</p>
      <ul className="mgmt-detail__reports mgmt-detail__feature-history" role="list">
        {features.map(([feature, label]) => {
          const status = latest && modulesBySequence.get(latest.sequence)?.[feature];
          const previousStatus = previous && modulesBySequence.get(previous.sequence)?.[feature];
          let comparable = 0;
          let gaps = 0;
          let change: { from: ReportedFeatureStatus; to: ReportedFeatureStatus; before: RecentReport; after: RecentReport } | undefined;

          for (let index = 1; index < recent.length; index += 1) {
            const after = recent[index - 1];
            const before = recent[index];
            const from = modulesBySequence.get(before.sequence)?.[feature];
            const to = modulesBySequence.get(after.sequence)?.[feature];
            if (from === undefined || to === undefined || !canCompare(after, before)) continue;

            comparable += 1;
            if (after.sequence - before.sequence >= 2) gaps += 1;
            if (from !== to) change ??= { from, to, before, after };
          }

          return (
            <li key={feature} data-feature={feature}>
              <h4>{label}</h4>
              <dl className="mgmt-detail__fields">
                <dt>최신 보고 상태</dt>
                <dd>{status !== undefined ? reportedFeatureLabels[status] : previousStatus !== undefined ? (
                  <>
                    미확인 · 최신 보고에서 누락
                    <small className="mgmt-detail__timestamp">
                      직전 보고 순번 {previous.sequence} · {reportedFeatureLabels[previousStatus]}
                    </small>
                  </>
                ) : "미확인"}</dd>
                <dt>최근 관측 변경</dt>
                <dd>{change ? (
                  <>
                    {reportedFeatureLabels[change.from]} → {reportedFeatureLabels[change.to]}
                    <small className="mgmt-detail__timestamp">
                      이전 보고 순번 {change.before.sequence} · 이후 보고 순번 {change.after.sequence} · 서버 수신 <Timestamp value={change.after.receivedAt} />
                    </small>
                  </>
                ) : comparable > 0 ? "비교 가능한 보고에서 상태 변경 없음" : "비교 가능한 보고 쌍 없음"}</dd>
                {gaps > 0 && (
                  <>
                    <dt>순번 공백</dt>
                    <dd data-testid="feature-history-gaps">비교한 {gaps}쌍에서 중간 보고를 확인할 수 없습니다.</dd>
                  </>
                )}
                {comparable > 0 && comparable < adjacentCount && (
                  <>
                    <dt>비교 범위</dt>
                    <dd>일부 보고만 비교 가능 ({comparable}/{adjacentCount}쌍)</dd>
                  </>
                )}
              </dl>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
