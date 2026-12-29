import type { RelayIncidentSummary } from "../src/components/management/contracts.ts";
import { exactRecord, positiveInteger, timestamp } from "./batchValidation.ts";

const SUMMARY_FIELDS = ["scopeRevision", "asOf", "items"];
const STATUS_FIELDS = ["failed", "confirming", "unknown", "outage", "suspended"];
const ITEM_FIELDS = ["pool", "affected", "lastFailureAt", ...STATUS_FIELDS];

export function validRelayIncidentSummary(value: unknown): value is RelayIncidentSummary {
  if (!exactRecord(value, SUMMARY_FIELDS)) return false;
  const { scopeRevision, items } = value;
  if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision ||
      !Array.isArray(items)) return false;

  const asOf = timestamp(value.asOf);
  if (!Number.isFinite(asOf)) return false;

  let previousPool = 0;
  for (const item of items) {
    if (!exactRecord(item, ITEM_FIELDS) || !positiveInteger(item.pool) ||
        item.pool > 65_535 || item.pool <= previousPool || !positiveInteger(item.affected) ||
        !(timestamp(item.lastFailureAt) <= asOf)) return false;

    let remaining = item.affected;
    for (const status of STATUS_FIELDS) {
      const count = item[status];
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > remaining) return false;
      remaining -= count;
    }
    if (remaining !== 0) return false;
    previousPool = item.pool;
  }
  return true;
}
