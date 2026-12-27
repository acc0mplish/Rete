import { useId, useLayoutEffect, useState } from "react";
import type { ClientFilters, DeviceRow, FeatureId, FeatureStatus, ManagementHomeProps } from "./contracts.ts";

const numbers = new Intl.NumberFormat("ko-KR");
const features: Readonly<Record<FeatureId, string>> = {
  terminal: "터미널",
  "clipboard.text-image": "클립보드 텍스트·이미지",
  "core.host": "호스트",
};
const statuses: Readonly<Record<FeatureStatus, string>> = {
  available: "사용 가능으로 보고됨",
  "not-included": "빌드 미포함",
  "policy-blocked": "정책 차단",
  "permission-required": "현장 권한 필요",
  "not-applicable": "해당 없음",
  unknown: "미보고",
};
const featureIds = Object.keys(features) as FeatureId[];
const featureStatuses = Object.keys(statuses) as FeatureStatus[];

export function changeFeature(filters: ClientFilters, feature: FeatureId | null): ClientFilters {
  return { ...filters, feature, featureStatus: null };
}

export function FeatureFilter({ filters, page, onFiltersChange }:
  Pick<ManagementHomeProps, "filters" | "page" | "onFiltersChange">) {
  const hintId = useId();
  const supported = page.kind === "ready" ? page.data.featureFilters === true : undefined;
  const [previouslySupported, setPreviouslySupported] = useState(supported === true);
  useLayoutEffect(() => {
    if (supported !== undefined) setPreviouslySupported(supported);
  }, [supported]);
  if (!(supported ?? previouslySupported)) return null;

  const feature = filters.feature ?? null;
  const counts = feature !== null && page.kind === "ready" && !page.refreshing ? page.data.featureCounts : undefined;
  const options = featureStatuses.filter(status => status !== "not-applicable" || feature === "core.host");
  return (
    <>
      <select aria-label="기능" aria-describedby={hintId} data-testid="feature-filter" value={feature ?? ""}
        onChange={event => {
          const value = event.currentTarget.value;
          onFiltersChange(changeFeature(filters, featureIds.find(id => id === value) ?? null));
        }}>
        <option value="">전체 기능</option>
        {featureIds.map(id => <option key={id} value={id}>{features[id]}</option>)}
      </select>
      <select aria-label="기능 보고 상태" aria-describedby={hintId} data-testid="feature-status-filter"
        disabled={feature === null} value={feature === null ? "" : filters.featureStatus ?? ""}
        onChange={event => {
          const value = event.currentTarget.value;
          onFiltersChange({ ...filters, featureStatus: options.find(status => status === value) ?? null });
        }}>
        <option value="">전체 기능 보고 상태</option>
        {options.map(status => (
          <option key={status} value={status}>
            {statuses[status]}{counts && ` (${numbers.format(counts[status])})`}
          </option>
        ))}
      </select>
      <span id={hintId} className="rm-list-secondary rm-list-feature-hint">
        마지막 보고 기준이며 현재 실행 승인 여부와 무관합니다.
      </span>
    </>
  );
}

export function FeatureReport({ report, feature }: {
  readonly report: DeviceRow["featureReport"];
  readonly feature: ClientFilters["feature"];
}) {
  if (!report || report.id !== feature) return null;
  return <span className="rm-list-secondary" data-testid="feature-report">{features[report.id]} · {statuses[report.status]}</span>;
}
