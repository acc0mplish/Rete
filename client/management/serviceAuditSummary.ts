import type { ServiceAuditSummary, ServiceAuditSummaryItem } from "../src/components/management/contracts.ts";

const ACTIONS = ["inventory:read", "report-watches:read", "policy-evidence:read"] as const;
const SUMMARY_FIELDS = ["scopeRevision", "asOf", "from", "items"];
const ITEM_FIELDS = ["action", "ok", "denied", "invalidQuery", "cursorExpired", "returnedCount", "lastAt"];
const WINDOW_MS = 86_400_000;
const PAGE_SIZE = 20;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validItem(value: unknown, action: ServiceAuditSummaryItem["action"], from: number, asOf: number): boolean {
  if (!exactRecord(value, ITEM_FIELDS) || value.action !== action) return false;
  const { ok, denied, invalidQuery, cursorExpired, returnedCount, lastAt } = value;
  if (!validCount(ok) || !validCount(denied) || !validCount(invalidQuery) ||
      !validCount(cursorExpired) || !validCount(returnedCount) || returnedCount > ok * PAGE_SIZE) return false;
  if (ok === 0 && denied === 0 && invalidQuery === 0 && cursorExpired === 0) return lastAt === null;
  const lastTime = timestamp(lastAt);
  return lastTime > from && lastTime <= asOf;
}

export function validServiceAuditSummary(value: unknown): value is ServiceAuditSummary {
  if (!exactRecord(value, SUMMARY_FIELDS)) return false;
  const { scopeRevision, items } = value;
  if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision ||
      !Array.isArray(items) || items.length !== ACTIONS.length) return false;
  const asOf = timestamp(value.asOf);
  const from = timestamp(value.from);
  return asOf - from === WINDOW_MS && ACTIONS.every((action, index) => validItem(items[index], action, from, asOf));
}
