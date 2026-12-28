import type { AssetBatch, AssetLookup, AssetRecord } from "../src/components/management/contracts.ts";
import { exactRecord, validCount, validTimestamp } from "./groupHealth.ts";

const LOOKUP_FIELDS = ["scopeRevision", "asOf", "id", "record"];
const BATCH_FIELDS = ["scopeRevision", "asOf", "items"];
const BATCH_ITEM_FIELDS = ["id", "record"];
const PLANNED_FIELDS = ["kind", "siteId", "name"];
const ACTIVE_FIELDS = [
  ...PLANNED_FIELDS, "generation", "lastReportAt", "suspended", "collectionOutage", "event", "recordedAt",
];
const ACTIVE_RECEIPT_FIELDS = [...ACTIVE_FIELDS, "firstReceipt"];
const RECEIPT_FIELDS = ["generation", "sequence", "receivedAt"];
const RETIRED_FIELDS = ["kind", "siteId", "generation", "retiredAt"];
const ACTIVE_EVENTS: ReadonlySet<unknown> = new Set(["registered", "baseline", "moved", "replaced", "reactivated"]);

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validGeneration(value: unknown): boolean {
  return validCount(value) && value >= 1;
}

function hasAssetKind(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "kind");
}

function validAssetRecord(value: unknown, includeFirstReceipt = false): value is AssetRecord {
  if (!hasAssetKind(value)) return false;
  switch (value.kind) {
    case "planned":
      return exactRecord(value, PLANNED_FIELDS) && nonblank(value.siteId) && nonblank(value.name);
    case "active": {
      const receipt = value.firstReceipt;
      return exactRecord(value, includeFirstReceipt ? ACTIVE_RECEIPT_FIELDS : ACTIVE_FIELDS) &&
        nonblank(value.siteId) && nonblank(value.name) &&
        validGeneration(value.generation) && (value.lastReportAt === null || validTimestamp(value.lastReportAt)) &&
        typeof value.suspended === "boolean" && typeof value.collectionOutage === "boolean" &&
        ACTIVE_EVENTS.has(value.event) && validTimestamp(value.recordedAt) &&
        (!includeFirstReceipt || receipt === null ||
          (exactRecord(receipt, RECEIPT_FIELDS) && receipt.generation === value.generation &&
            validGeneration(receipt.sequence) && validTimestamp(receipt.receivedAt) && value.lastReportAt !== null));
    }
    case "retired":
      return exactRecord(value, RETIRED_FIELDS) && nonblank(value.siteId) &&
        validGeneration(value.generation) && validTimestamp(value.retiredAt);
    default:
      return false;
  }
}

export function validAssetLookup(value: unknown, id: string): value is AssetLookup {
  return exactRecord(value, LOOKUP_FIELDS) &&
    nonblank(value.scopeRevision) && value.scopeRevision.trim() === value.scopeRevision &&
    validTimestamp(value.asOf) && value.id === id &&
    (value.record === null || validAssetRecord(value.record));
}

export function validAssetBatch(value: unknown, ids: readonly string[], includeFirstReceipt?: boolean): value is AssetBatch {
  if (!exactRecord(value, BATCH_FIELDS) ||
      !nonblank(value.scopeRevision) || value.scopeRevision.trim() !== value.scopeRevision ||
      !validTimestamp(value.asOf) || !Array.isArray(value.items) || value.items.length !== ids.length) return false;

  const { items } = value;
  return ids.every((id, index) => {
    const item: unknown = items[index];
    return exactRecord(item, BATCH_ITEM_FIELDS) && item.id === id &&
      (item.record === null || validAssetRecord(item.record, includeFirstReceipt === true));
  });
}
