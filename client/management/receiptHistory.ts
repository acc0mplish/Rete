import type { ReceiptPage, ReceiptQuery, ScopeRevision } from "../src/components/management/contracts.ts";

const PAGE_SIZE = 20;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function receiptHistoryPath({ device, operationId, cursor }: ReceiptQuery): string {
  const params = new URLSearchParams();
  if (device !== "") params.set("device", device);
  if (operationId !== "") params.set("operationId", operationId);
  if (cursor !== null) params.set("cursor", cursor);
  return params.size ? "/assignment-receipts?" + params : "/assignment-receipts";
}

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validPageSize(total: number, count: number, nextCursor: string | null, cursor: string | null): boolean {
  if (cursor === null && count !== Math.min(total, PAGE_SIZE)) return false;
  if (cursor !== null && total <= PAGE_SIZE) return false;
  if (nextCursor === null) {
    return cursor === null ? count === total : count === (total % PAGE_SIZE || PAGE_SIZE);
  }
  return typeof nextCursor === "string" && nextCursor.trim().length > 0 && nextCursor.length <= 512 &&
    nextCursor !== cursor && count === PAGE_SIZE && total > (cursor === null ? PAGE_SIZE : 2 * PAGE_SIZE);
}

export function validReceiptPage(data: ReceiptPage, query: ReceiptQuery, revision: ScopeRevision): boolean {
  if (!data || data.scopeRevision !== revision ||
      !hasExactKeys(data, ["scopeRevision", "total", "items", "nextCursor"]) ||
      !Number.isSafeInteger(data.total) || data.total < 0 ||
      (query.operationId !== "" && data.total > 1) || !Array.isArray(data.items) ||
      !validPageSize(data.total, data.items.length, data.nextCursor, query.cursor)) return false;

  const seen = new Set<string>();
  let previous: ReceiptPage["items"][number] | undefined;
  for (const row of data.items) {
    if (!row || typeof row.operationId !== "string" || !OPERATION_ID.test(row.operationId) ||
        seen.has(row.operationId) || (query.operationId !== "" && row.operationId !== query.operationId) ||
        !hasExactKeys(row, ["operationId", "completedAt", "targetCount", "updated", "snapshotHash"]) ||
        !validTimestamp(row.completedAt) || !Number.isSafeInteger(row.targetCount) ||
        row.targetCount < 1 || row.targetCount > 100 ||
        !Number.isSafeInteger(row.updated) || row.updated < 0 || row.updated > row.targetCount ||
        typeof row.snapshotHash !== "string" || !/^[0-9a-f]{64}$/.test(row.snapshotHash)) return false;
    if (previous && (previous.completedAt < row.completedAt ||
        (previous.completedAt === row.completedAt && previous.operationId > row.operationId))) return false;
    seen.add(row.operationId);
    previous = row;
  }
  return true;
}
