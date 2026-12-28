import { REPORT_STATES, type FeatureId, type FeatureStatus, type GroupBreakdownRow, type GroupHealth, type GroupHealthQuery } from "../src/components/management/contracts.ts";

const FIELDS = ["scopeRevision", "asOf", "siteId", "groupId", "total", "unassigned", "reports", "versions"];
const EXTENDED_FIELDS = [...FIELDS, "featureCounts", "reportStates"];
const BREAKDOWN_FIELDS = [...EXTENDED_FIELDS, "breakdown"];
const ROW_FIELDS = ["groupId", "total", "reports", "versions"];
const FEATURE_IDS = ["terminal", "clipboard.text-image", "core.host"] as const satisfies readonly FeatureId[];
const FEATURE_STATUSES = [
  "available", "not-included", "policy-blocked", "permission-required", "not-applicable", "unknown",
] as const satisfies readonly FeatureStatus[];
const REPORT_KEYS = [
  "suspended", "outage", "pending", "never", "delayed", "longUnreported", "normal",
] as const satisfies readonly (keyof GroupHealth["reports"])[];
const VERSION_KEYS = [
  "below", "met", "unknown", "unconfigured",
] as const satisfies readonly (keyof GroupHealth["versions"])[];

export function groupScopeParams({ siteId, groupId }: GroupHealthQuery): URLSearchParams | null {
  if (typeof siteId !== "string" || !/^[\p{L}\p{M}\p{N} _-]{1,64}$/u.test(siteId) ||
      siteId.trim() === "") return null;
  if (groupId !== null && !validGroupId(groupId)) return null;
  const params = new URLSearchParams({ site: siteId });
  if (groupId !== null) params.set("group", groupId);
  return params;
}

export function groupHealthPath(query: GroupHealthQuery): string | null {
  if (!validBreakdownQuery(query)) return null;
  const params = groupScopeParams(query);
  if (params === null) return null;
  if (query.includeBreakdown === true) params.set("breakdown", "1");
  return "/group-health?" + params;
}

function validGroupId(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

function validBreakdownQuery({ groupId, includeBreakdown }: GroupHealthQuery): boolean {
  return includeBreakdown === undefined || (includeBreakdown === true && groupId === null);
}

export function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function countsMatch<Key extends string>(
  value: unknown, keys: readonly Key[], expected: number,
): value is Readonly<Record<Key, number>> {
  if (!exactRecord(value, keys)) return false;
  let remaining = expected;
  for (const key of keys) {
    const count = value[key];
    if (!validCount(count) || count > remaining) return false;
    remaining -= count;
  }
  return remaining === 0;
}

export function validGroupHealth(value: unknown, query: GroupHealthQuery): value is GroupHealth {
  if (!validBreakdownQuery(query)) return false;
  const compare = query.includeBreakdown === true;
  const extended = exactRecord(value, compare ? BREAKDOWN_FIELDS : EXTENDED_FIELDS);
  if (!extended && (compare || !exactRecord(value, FIELDS))) return false;
  const { scopeRevision, asOf, siteId, groupId, total, unassigned, reports, versions } = value;
  return typeof scopeRevision === "string" && scopeRevision !== "" && scopeRevision.trim() === scopeRevision &&
    validTimestamp(asOf) && siteId === query.siteId && groupId === query.groupId &&
    validCount(total) && validCount(unassigned) && unassigned <= total &&
    (groupId === null || (total > 0 && unassigned === 0)) &&
    countsMatch(reports, REPORT_KEYS, total) && countsMatch(versions, VERSION_KEYS, reports.normal) &&
    (!extended || (
      validFeatureCounts(value.featureCounts, total) && countsMatch(value.reportStates, REPORT_STATES, total)
    )) &&
    (!compare || validBreakdown(value.breakdown, { total, reports, versions }, unassigned));
}

function validBreakdown(
  value: unknown, site: Omit<GroupBreakdownRow, "groupId">, unassigned: number,
): boolean {
  if (!Array.isArray(value)) return false;
  let remainingTotal = site.total;
  const remainingReports = { ...site.reports };
  const remainingVersions = { ...site.versions };
  let previousGroupId = "";
  let unassignedTotal = 0;

  for (const [index, row] of value.entries()) {
    if (!exactRecord(row, ROW_FIELDS)) return false;
    const { groupId, total, reports, versions } = row;
    if (!validCount(total) || total === 0 || total > remainingTotal ||
        !countsMatch(reports, REPORT_KEYS, total) || !countsMatch(versions, VERSION_KEYS, reports.normal)) return false;
    if (groupId === null) {
      if (index !== value.length - 1) return false;
      unassignedTotal = total;
    } else {
      if (!validGroupId(groupId) || groupId <= previousGroupId) return false;
      previousGroupId = groupId;
    }
    remainingTotal -= total;
    for (const key of REPORT_KEYS) {
      remainingReports[key] -= reports[key];
      if (remainingReports[key] < 0) return false;
    }
    for (const key of VERSION_KEYS) {
      remainingVersions[key] -= versions[key];
      if (remainingVersions[key] < 0) return false;
    }
  }

  return remainingTotal === 0 && unassignedTotal === unassigned &&
    REPORT_KEYS.every(key => remainingReports[key] === 0) &&
    VERSION_KEYS.every(key => remainingVersions[key] === 0);
}

function validFeatureCounts(value: unknown, total: number): boolean {
  if (!exactRecord(value, FEATURE_IDS)) return false;
  return FEATURE_IDS.every(id => {
    const counts = value[id];
    return countsMatch(counts, FEATURE_STATUSES, total) &&
      (id === "core.host" || counts["not-applicable"] === 0);
  });
}
