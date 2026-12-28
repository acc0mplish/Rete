import { OS_LABELS, REPORT_STATE_LABELS, VERSION_STATE_LABELS } from "./contracts.ts";
import type { ClientFilters, ScopeOptions, VersionSource } from "./contracts.ts";
import {
  ASSIGNMENT_GAP_OPTIONS, CERTIFICATE_STATE_LABELS, DESKTOP_CHANGE_LABELS, FEATURE_LABELS, FEATURE_STATUS_LABELS,
  POLICY_REPORT_LABELS, PREFLIGHT_CHANGE_LABELS, REPORT_MODE_LABELS,
} from "./filterLabels.ts";

export type ActiveFilterKey = Exclude<keyof ClientFilters, "sort">;

const unavailable = "확인 불가";

export const VERSION_SOURCE_LABELS: Readonly<Record<VersionSource, string>> = {
  desktop: "데스크톱 파일 근거 있음",
  other: "데스크톱 근거 없는 보고",
  unreported: "미보고",
};

export function activeFilters(
  filters: ClientFilters,
  scope: ScopeOptions,
  policyAvailable: boolean,
  assignmentGapAvailable: boolean,
): readonly { key: ActiveFilterKey; label: string }[] {
  const { q, site, group, os, status, reportMode, versionState, versionSource,
    feature, featureStatus, policyReport, certificateState, assignmentGap, desktopChange, preflightChange } = filters;
  const items: { key: ActiveFilterKey; label: string }[] = [];

  if (q) items.push({ key: "q", label: `검색어: ${q.trim() ? q : "공백"}` });
  if (site) {
    const label = scope.sites.find(option => option.id === site)?.label ?? unavailable;
    items.push({ key: "site", label: `사업장: ${label}` });
  }
  if (group) {
    const option = scope.groups.find(option => option.id === group);
    let label = option?.label ?? unavailable;
    if (option && scope.groups.some(other => other.id !== group && other.label === option.label)) {
      const siteLabel = scope.sites.find(site => site.id === option.siteId)?.label ?? unavailable;
      label += ` · ${siteLabel}`;
    }
    items.push({ key: "group", label: `그룹: ${label}` });
  }
  if (os) {
    const option = scope.os.find(option => option.id === os);
    const label = option?.id === "unknown" ? OS_LABELS.unknown : option?.label ?? unavailable;
    items.push({ key: "os", label: `OS: ${label}` });
  }
  if (status) items.push({ key: "status", label: `보고 상태: ${REPORT_STATE_LABELS[status]}` });
  if (reportMode) items.push({ key: "reportMode", label: `관리 보고: ${REPORT_MODE_LABELS[reportMode]}` });
  if (versionState) items.push({ key: "versionState", label: `버전 목표 상태: ${VERSION_STATE_LABELS[versionState]}` });
  if (versionSource) items.push({ key: "versionSource", label: `버전 근거: ${VERSION_SOURCE_LABELS[versionSource]}` });
  if (feature) items.push({ key: "feature", label: `기능: ${FEATURE_LABELS[feature]}` });
  if (featureStatus) {
    items.push({ key: "featureStatus", label: `기능 보고 상태: ${FEATURE_STATUS_LABELS[featureStatus]}` });
  }
  if (policyAvailable && policyReport) {
    items.push({ key: "policyReport", label: `보고된 정책: ${POLICY_REPORT_LABELS[policyReport]}` });
  }
  if (policyAvailable && certificateState) {
    items.push({ key: "certificateState", label: `보고 인증서 만료 상태: ${CERTIFICATE_STATE_LABELS[certificateState]}` });
  }
  if (policyAvailable && desktopChange) {
    items.push({ key: "desktopChange", label: `데스크톱 빌드 변화: ${DESKTOP_CHANGE_LABELS[desktopChange]}` });
  }
  if (policyAvailable && preflightChange) {
    items.push({ key: "preflightChange", label: `플랫폼 점검 변화: ${PREFLIGHT_CHANGE_LABELS[preflightChange]}` });
  }
  if (assignmentGapAvailable && assignmentGap) {
    const label = ASSIGNMENT_GAP_OPTIONS.find(([key]) => key === assignmentGap)?.[1] ?? unavailable;
    items.push({ key: "assignmentGap", label: `분류 배정 상태: ${label}` });
  }
  return items;
}

export function removeFilter(filters: ClientFilters, key: ActiveFilterKey): ClientFilters {
  if (key === "q") return { ...filters, q: "" };
  if (key === "feature") return { ...filters, feature: null, featureStatus: null };
  return { ...filters, [key]: null };
}
