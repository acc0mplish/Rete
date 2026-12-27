import { REPORT_STATES, type FeatureId, type FeatureStatus, type GroupHealth, type GroupHealthQuery } from "../src/components/management/contracts.ts";

const FIELDS = ["scopeRevision", "asOf", "siteId", "groupId", "total", "unassigned", "reports", "versions"];
const EXTENDED_FIELDS = [...FIELDS, "featureCounts", "reportStates"];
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
  if (groupId !== null &&
      (typeof groupId !== "string" || groupId.length !== 64 || !/^[0-9a-f]{64}$/.test(groupId))) return null;
  const params = new URLSearchParams({ site: siteId });
  if (groupId !== null) params.set("group", groupId);
  return params;
}

export function groupHealthPath(query: GroupHealthQuery): string | null {
  const params = groupScopeParams(query);
  return params === null ? null : "/group-health?" + params;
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
  const extended = exactRecord(value, EXTENDED_FIELDS);
  if (!extended && !exactRecord(value, FIELDS)) return false;
  const { scopeRevision, asOf, siteId, groupId, total, unassigned, reports, versions } = value;
  return typeof scopeRevision === "string" && scopeRevision !== "" && scopeRevision.trim() === scopeRevision &&
    validTimestamp(asOf) && siteId === query.siteId && groupId === query.groupId &&
    validCount(total) && validCount(unassigned) && unassigned <= total &&
    (groupId === null || (total > 0 && unassigned === 0)) &&
    countsMatch(reports, REPORT_KEYS, total) && countsMatch(versions, VERSION_KEYS, reports.normal) &&
    (!extended || (
      validFeatureCounts(value.featureCounts, total) && countsMatch(value.reportStates, REPORT_STATES, total)
    ));
}

function validFeatureCounts(value: unknown, total: number): boolean {
  if (!exactRecord(value, FEATURE_IDS)) return false;
  return FEATURE_IDS.every(id => {
    const counts = value[id];
    return countsMatch(counts, FEATURE_STATUSES, total) &&
      (id === "core.host" || counts["not-applicable"] === 0);
  });
}
