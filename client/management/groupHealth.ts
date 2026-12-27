import type { GroupHealth, GroupHealthQuery } from "../src/components/management/contracts.ts";

const FIELDS = ["scopeRevision", "asOf", "siteId", "groupId", "total", "unassigned", "reports", "versions"];
const REPORT_KEYS = [
  "suspended", "outage", "pending", "never", "delayed", "longUnreported", "normal",
] as const satisfies readonly (keyof GroupHealth["reports"])[];
const VERSION_KEYS = [
  "below", "met", "unknown", "unconfigured",
] as const satisfies readonly (keyof GroupHealth["versions"])[];

export function groupHealthPath({ siteId, groupId }: GroupHealthQuery): string | null {
  if (typeof siteId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(siteId)) return null;
  if (groupId !== null &&
      (typeof groupId !== "string" || groupId.length !== 64 || !/^[0-9a-f]{64}$/.test(groupId))) return null;
  const params = new URLSearchParams({ site: siteId });
  if (groupId !== null) params.set("group", groupId);
  return "/group-health?" + params;
}

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validCount(value: unknown): value is number {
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
  if (!exactRecord(value, FIELDS)) return false;
  const { scopeRevision, asOf, siteId, groupId, total, unassigned, reports, versions } = value;
  return typeof scopeRevision === "string" && scopeRevision !== "" && scopeRevision.trim() === scopeRevision &&
    validTimestamp(asOf) && siteId === query.siteId && groupId === query.groupId &&
    validCount(total) && validCount(unassigned) && unassigned <= total &&
    (groupId === null || (total > 0 && unassigned === 0)) &&
    countsMatch(reports, REPORT_KEYS, total) && countsMatch(versions, VERSION_KEYS, reports.normal);
}
