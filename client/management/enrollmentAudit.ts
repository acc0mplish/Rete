import type {
  EnrollmentAuditPage, EnrollmentAuditQuery,
} from "../src/components/management/contracts.ts";

const PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 512;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_ID = /^[0-9a-f]{64}$/;
const SUFFIX = /^[0-9a-f]{12}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function enrollmentAuditPath({ device, site, action, cursor }: EnrollmentAuditQuery): string {
  const params = new URLSearchParams();
  if (device !== "") params.set("device", device);
  if (site !== null) params.set("site", site);
  if (action !== null) params.set("action", action);
  if (cursor !== null) params.set("cursor", cursor);
  return params.size ? "/enrollment-audit?" + params : "/enrollment-audit";
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validPageSize({ total, items, nextCursor }: EnrollmentAuditPage, cursor: string | null): boolean {
  const count = items.length;
  if (cursor === null && count !== Math.min(total, PAGE_SIZE)) return false;
  if (cursor !== null && total <= PAGE_SIZE) return false;
  if (nextCursor === null) {
    return cursor === null ? total === count : count === (total % PAGE_SIZE || PAGE_SIZE);
  }
  return nonblank(nextCursor) && nextCursor.length <= MAX_CURSOR_LENGTH && nextCursor !== cursor &&
    count === PAGE_SIZE && total > (cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE);
}

export function validEnrollmentAuditPage(data: EnrollmentAuditPage, query: EnrollmentAuditQuery): boolean {
  if (!nonblank(data?.scopeRevision) || Object.keys(data).length !== 4 ||
      !Number.isSafeInteger(data.total) || data.total < 0 || !Array.isArray(data.items) ||
      !validPageSize(data, query.cursor)) return false;

  const seen = new Set<string>();
  for (const row of data.items) {
    if (typeof row?.eventId !== "string" || !EVENT_ID.test(row.eventId) || seen.has(row.eventId) ||
        Object.keys(row).length !== 7 || typeof row.id !== "string" || !ID.test(row.id) ||
        !nonblank(row.siteId) || !validTimestamp(row.recordedAt) ||
        typeof row.fingerprintSuffix !== "string" || !SUFFIX.test(row.fingerprintSuffix)) return false;
    switch (row.action) {
      case "invalidate":
        if (row.actor !== null) return false;
        break;
      case "approve":
      case "revoke":
        if (typeof row.actor !== "string" || !ID.test(row.actor)) return false;
        break;
      default:
        return false;
    }
    if ((query.device !== "" && row.id !== query.device) ||
        (query.site !== null && row.siteId !== query.site) ||
        (query.action !== null && row.action !== query.action)) return false;
    seen.add(row.eventId);
  }
  return true;
}
