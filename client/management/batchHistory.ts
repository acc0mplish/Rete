import type {
  BatchHistoryItem, BatchHistoryPage, BatchHistoryQuery, BatchHistoryState,
} from "../src/components/management/contracts.ts";
import { validReportWatchOperationId, validReportWatchRevision } from "./reportWatch.ts";

const PAGE_SIZE = 20;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CURSOR = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
const PAGE_FIELDS = ["scopeRevision", "total", "items", "nextCursor"];
const ITEM_FIELDS = ["operationId", "startedAt", "targetCount", "snapshotHash"];
const QUERY_FIELDS = ["device", "cursor"];
const STATES: ReadonlySet<unknown> = new Set<BatchHistoryState>([
  "waiting", "received", "expired", "interrupted", "cancelled", "suspended", "busy", "attention",
]);

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validBatchHistoryQuery(query: unknown): query is BatchHistoryQuery {
  const validShape = exactRecord(query, QUERY_FIELDS) ||
    (exactRecord(query, [...QUERY_FIELDS, "state"]) && STATES.has(query.state));
  return validShape &&
    (query.device === null || (typeof query.device === "string" && DEVICE_ID.test(query.device))) &&
    (query.cursor === null || (typeof query.cursor === "string" && query.cursor.length > 0));
}

export function validBatchHistoryCursor(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && CURSOR.test(value);
}

export function batchHistoryPath({ device, cursor, state }: BatchHistoryQuery): string {
  const params = new URLSearchParams();
  if (device !== null) params.set("device", device);
  if (cursor !== null) params.set("cursor", cursor);
  if (state !== undefined) params.set("state", state);
  return params.size ? "/report-watch-history?" + params : "/report-watch-history";
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validItem(item: unknown): item is BatchHistoryItem {
  return exactRecord(item, ITEM_FIELDS) && validReportWatchOperationId(item.operationId) &&
    validTimestamp(item.startedAt) && typeof item.targetCount === "number" &&
    Number.isSafeInteger(item.targetCount) && item.targetCount >= 1 && item.targetCount <= 100 &&
    validReportWatchRevision(item.snapshotHash);
}

function validPageSize(total: number, count: number, nextCursor: unknown, cursor: string | null): boolean {
  if (cursor === null && count !== Math.min(total, PAGE_SIZE)) return false;
  if (cursor !== null && total <= PAGE_SIZE) return false;
  if (nextCursor === null) {
    return count === (cursor === null ? total : total % PAGE_SIZE || PAGE_SIZE);
  }
  return validBatchHistoryCursor(nextCursor) && nextCursor !== cursor && count === PAGE_SIZE &&
    total > (cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE);
}

export function validBatchHistoryPage(
  data: unknown, cursor: string | null, state?: BatchHistoryState,
): data is BatchHistoryPage {
  const fields = state === undefined ? PAGE_FIELDS : [...PAGE_FIELDS, "state"];
  if (!exactRecord(data, fields) || data.state !== state || typeof data.scopeRevision !== "string" ||
      data.scopeRevision.trim() === "" || typeof data.total !== "number" ||
      !Number.isSafeInteger(data.total) || data.total < 0 || !Array.isArray(data.items) ||
      !validPageSize(data.total, data.items.length, data.nextCursor, cursor)) return false;

  const seen = new Set<string>();
  let previous: BatchHistoryItem | undefined;
  for (const item of data.items) {
    if (!validItem(item) || seen.has(item.operationId)) return false;
    if (previous && (previous.startedAt < item.startedAt ||
        (previous.startedAt === item.startedAt && previous.operationId > item.operationId))) return false;
    seen.add(item.operationId);
    previous = item;
  }
  return true;
}
