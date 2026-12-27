import type {
  DeviceId, ReportWatchAuditPage, ReportWatchAuditQuery,
} from "../src/components/management/contracts.ts";
import { validReportWatchOperationId, validReportWatchRevision } from "./reportWatch.ts";

const PAGE_SIZE = 20;
const PAGE_FIELDS = ["scopeRevision", "id", "generation", "revision", "total", "items", "nextCursor"];
const ITEM_FIELDS = ["operationId", "state", "actor", "recordedAt", "sequence"];

export function reportWatchAuditPath(id: DeviceId, { operationId, state, cursor }: ReportWatchAuditQuery): string {
  const params = new URLSearchParams();
  if (operationId !== "") params.set("operationId", operationId);
  if (state !== null) params.set("state", state);
  if (cursor !== null) params.set("cursor", cursor);
  const path = "/report-watch-audit/" + id;
  return params.size ? path + "?" + params : path;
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

function positiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validPageSize(total: number, count: number, nextCursor: unknown, cursor: string | null): boolean {
  if (cursor === null && count !== Math.min(total, PAGE_SIZE)) return false;
  if (cursor !== null && total <= PAGE_SIZE) return false;
  if (nextCursor === null) {
    return count === (cursor === null ? total : (total % PAGE_SIZE || PAGE_SIZE));
  }
  return typeof nextCursor === "string" && nextCursor.trim() !== "" && nextCursor.length <= 512 &&
    nextCursor !== cursor && count === PAGE_SIZE && total > (cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE);
}

function validTransition(state: unknown, actor: unknown, sequence: unknown): boolean {
  switch (state) {
    case "waiting":
    case "cancelled":
      return (actor === "self" || actor === "admin") && sequence === null;
    case "received":
      return actor === "system" && positiveInteger(sequence);
    case "expired":
    case "interrupted":
      return actor === "system" && sequence === null;
    default:
      return false;
  }
}

export function validReportWatchAuditPage(value: unknown, query: ReportWatchAuditQuery): value is ReportWatchAuditPage {
  if (!exactRecord(value, PAGE_FIELDS) || typeof value.scopeRevision !== "string" || value.scopeRevision.trim() === "" ||
      typeof value.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value.id) ||
      !positiveInteger(value.generation) || !validReportWatchRevision(value.revision) ||
      typeof value.total !== "number" || !Number.isSafeInteger(value.total) || value.total < 0 ||
      !Array.isArray(value.items) || !validPageSize(value.total, value.items.length, value.nextCursor, query.cursor)) {
    return false;
  }

  const seen = new Set<string>();
  for (const row of value.items) {
    if (!exactRecord(row, ITEM_FIELDS) || !validReportWatchOperationId(row.operationId) ||
        !validTimestamp(row.recordedAt) || !validTransition(row.state, row.actor, row.sequence) ||
        (query.operationId !== "" && row.operationId !== query.operationId) ||
        (query.state !== null && row.state !== query.state)) return false;
    const key = row.operationId + ":" + row.state;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}
