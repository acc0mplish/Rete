import type { DeviceId, EnrollmentCodeSummary } from "../src/components/management/contracts.ts";

const SUMMARY_FIELDS = ["scopeRevision", "organizationId", "asOf", "items"];
const ITEM_FIELDS = ["id", "siteId", "state"];
const STATES = new Set<unknown>(["none", "pending", "consumed", "elapsed", "inactive", "unavailable"]);

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validAsOf(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function validEnrollmentCodeSummary(value: unknown, ids: readonly DeviceId[]): value is EnrollmentCodeSummary {
  if (!exactRecord(value, SUMMARY_FIELDS) || !nonblank(value.scopeRevision) ||
      !nonblank(value.organizationId) || !validAsOf(value.asOf)) return false;
  const { items } = value;
  return Array.isArray(items) && items.length === ids.length && ids.every((id, index) => {
    const item: unknown = items[index];
    return exactRecord(item, ITEM_FIELDS) && item.id === id && nonblank(item.siteId) && STATES.has(item.state);
  });
}
