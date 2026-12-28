import { FEATURE_LABELS, FEATURE_STATUS_LABELS } from "./filterLabels.ts";
import { featureContext } from "./featureContext.ts";
import { useId, useLayoutEffect, useState } from "react";
import type { ClientFilters, CollectionOutage, DeviceRow, FeatureId, FeatureStatus, ManagementHomeProps } from "./contracts.ts";

const numbers = new Intl.NumberFormat("ko-KR");
const featureIds = Object.keys(FEATURE_LABELS) as FeatureId[];
const featureStatuses = Object.keys(FEATURE_STATUS_LABELS) as FeatureStatus[];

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
        {featureIds.map(id => <option key={id} value={id}>{FEATURE_LABELS[id]}</option>)}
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
            {FEATURE_STATUS_LABELS[status]}{counts && ` (${numbers.format(counts[status])})`}
          </option>
        ))}
      </select>
      <span id={hintId} className="rm-list-secondary rm-list-feature-hint">
        <span>마지막 보고 기준이며 현재 실행 승인 여부와 무관합니다.</span>
        {feature !== null && (
          <span> 기능 상태 집계는 기능 상태·버전 목표·보고 상태 필터와 페이지 나누기를 적용하기 전 기준입니다.</span>
        )}
      </span>
    </>
  );
}

export function FeatureReport({ row, feature, outage }: {
  readonly row: DeviceRow;
  readonly feature: ClientFilters["feature"];
  readonly outage: CollectionOutage | null;
}) {
  const report = row.featureReport;
  if (!report || report.id !== feature) return null;
  const status = row.lastReportAt === null ? "unknown" : report.status;
  const controllerOnly = report.id === "core.host" && status === "not-applicable";
  return (
    <>
      <span className="rm-list-secondary" data-testid="feature-report">
        {FEATURE_LABELS[report.id]} · {FEATURE_STATUS_LABELS[status]}
      </span>
      <span className="rm-list-secondary" data-testid="feature-context">
        {controllerOnly && "제어 전용으로 보고됨 · "}{featureContext(row, outage)}
      </span>
    </>
  );
}
