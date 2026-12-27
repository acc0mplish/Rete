import { useId } from "react";
import { compareBuild } from "./buildComparison.ts";
import type { DeviceRecord, FeatureId } from "./contracts.ts";
import { reportedFeatureLabels } from "./FeatureHistory.tsx";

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

const reasonLabels = {
  missing: "직전 보고 또는 기능 보고가 누락되었습니다.",
  gap: "최신 보고와 직전 보고의 순번이 연속되지 않습니다.",
  clock: "보고 수신 시각이 역행했거나 올바르지 않습니다.",
  changed: "최신 보고와 직전 보고의 운영체제 또는 버전이 다릅니다.",
};

export function BuildComparison({ device }: { device: DeviceRecord }) {
  const headingId = useId();
  const comparison = compareBuild(device);
  if (comparison === null) return null;
  const { cell, previous, reason, rows } = comparison;

  return (
    <section className="mgmt-detail__section" data-testid="build-comparison"
      data-reason={reason ?? undefined} aria-labelledby={headingId}>
      <h3 id={headingId}>데스크톱 빌드 기준과 직전 기능 보고 대조</h3>
      <dl className="mgmt-detail__fields">
        <dt>M2 기준 셀</dt>
        <dd>{cell === null ? "미확인" : <code>{cell}</code>}</dd>
        <dt>직전 보고 순번</dt>
        <dd>{previous?.sequence ?? "미확인"}</dd>
      </dl>
      {reason && <p className="mgmt-detail__muted mgmt-detail__feature-guidance">비교 불가 · {reasonLabels[reason]}</p>}
      <ul className="mgmt-detail__reports mgmt-detail__feature-history" role="list">
        {rows.map(({ id, roles, status, mismatch }) => (
          <li key={id} data-testid="build-comparison-row" data-feature={id}
            data-mismatch={mismatch ? "true" : undefined}>
            <h4>{featureLabels[id]}</h4>
            <dl className="mgmt-detail__fields">
              <dt>기준 역할</dt>
              <dd>{roles === null ? "미확인" : roles.length === 0 ? "기준 미포함"
                : roles.map(role => roleLabels[role.toLowerCase()] ?? "미확인").join(" · ")}</dd>
              <dt>직전 보고 상태</dt>
              <dd>{status === null ? (reason ? "미확인" : "미확인 · 기능 보고 누락")
                : reportedFeatureLabels[status]}</dd>
            </dl>
            {mismatch && <p className="mgmt-detail__feature-guidance"><strong>기준과 보고의 차이 확인 필요</strong></p>}
          </li>
        ))}
      </ul>
      <p className="mgmt-detail__muted mgmt-detail__feature-guidance">
        최신 빌드 기준과 직전 기능 보고는 관측 근거입니다. 이 대조만으로 과거 빌드 프로필, 기능 보고의 출처,
        설치본 동일성, 실제 실행 가능 여부 또는 실행 권한을 확인할 수 없습니다.
      </p>
    </section>
  );
}
