import { useId } from "react";
import type { DeviceRecord, FeatureId } from "./contracts.ts";
import { compareFeatures } from "./featureComparison.ts";
import { featureComparisonReasons } from "./featureComparisonReasons.ts";
import { reportedFeatureLabels } from "./FeatureHistory.tsx";
import "./featureComparison.css";

const featureLabels: Record<FeatureId, string> = {
  terminal: "터미널",
  "clipboard.text-image": "텍스트·이미지 클립보드",
  "core.host": "호스트",
};

const roleLabels: Partial<Record<string, string>> = {
  host: "호스트",
  controller: "제어기",
  agent: "에이전트",
};

export function FeatureComparison({ device }: { device: DeviceRecord }) {
  const headingId = useId();
  const comparison = compareFeatures(device);
  if (comparison === null) return null;
  const { cell, previous, previousProfile, currentProfile, reason, rows } = comparison;

  return (
    <section className="mgmt-detail__section mgmt-feature-comparison" data-testid="feature-comparison"
      data-reason={reason ?? undefined} aria-labelledby={headingId}>
      <h3 id={headingId}>최신 기능 보고와 직전 데스크톱 빌드 대조</h3>
      <dl className="mgmt-detail__fields">
        <dt>M2 기준 셀</dt>
        <dd>{cell === null ? "미확인" : <code>{cell}</code>}</dd>
        <dt>직전 보고 순번</dt>
        <dd>{previous?.sequence ?? "미확인"}</dd>
        <dt>직전 빌드 프로필</dt>
        <dd>{previousProfile ?? "미확인"}</dd>
        <dt>최신 보고 프로필</dt>
        <dd>{currentProfile}</dd>
      </dl>
      {reason && (
        <p className="mgmt-detail__muted mgmt-detail__feature-guidance">
          비교 불가 · {featureComparisonReasons[reason]}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="mgmt-detail__reports mgmt-detail__feature-history" role="list">
          {rows.map(({ id, roles, status, mismatch }) => (
            <li key={id} data-testid="feature-comparison-row" data-feature={id}
              data-mismatch={mismatch ? "true" : undefined}>
              <h4>{featureLabels[id]}</h4>
              <dl className="mgmt-detail__fields">
                <dt>직전 빌드 기준 역할</dt>
                <dd>{roles === null ? "미확인" : roles.length === 0 ? "기준 미포함"
                  : roles.map(role => roleLabels[role.toLowerCase()] ?? "미확인").join(" · ")}</dd>
                <dt>최신 기능 보고 상태</dt>
                <dd>{status !== null ? reportedFeatureLabels[status]
                  : currentProfile === "controller" && id === "core.host" ? "제어 전용 · 대상 아님" : "미확인"}</dd>
              </dl>
              {mismatch && <p className="mgmt-detail__feature-guidance"><strong>기준과 보고의 차이 확인 필요</strong></p>}
            </li>
          ))}
        </ul>
      )}
      <p className="mgmt-detail__muted mgmt-detail__feature-guidance">
        이 대조는 서버에 수락된 보고를 기준으로 합니다. 동일 빌드 여부, 실제 실행 가능 여부 및 실행 권한은 별도 확인이 필요합니다.
      </p>
    </section>
  );
}
