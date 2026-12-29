import type { RelayAlertSummary } from "../src/components/management/contracts.ts";
import { exactRecord, positiveInteger, timestamp } from "./batchValidation.ts";

const SUMMARY_FIELDS = ["scopeRevision", "asOf", "items"];
const ITEM_FIELDS = ["pool", "affected", "lastAt"];
const WINDOW_MS = 300_000;

export function validRelayAlertSummary(value: unknown): value is RelayAlertSummary {
  if (!exactRecord(value, SUMMARY_FIELDS)) return false;
  const { scopeRevision, items } = value;
  if (typeof scopeRevision !== "string" || !scopeRevision || scopeRevision.trim() !== scopeRevision ||
      !Array.isArray(items)) return false;

  const asOf = timestamp(value.asOf);
  if (!Number.isFinite(asOf)) return false;

  let previousPool = 0;
  for (const item of items) {
    if (!exactRecord(item, ITEM_FIELDS) || !positiveInteger(item.pool) ||
        item.pool > 65_535 || item.pool <= previousPool || !positiveInteger(item.affected)) return false;
    const lastAt = timestamp(item.lastAt);
    if (!(lastAt > asOf - WINDOW_MS && lastAt <= asOf)) return false;
    previousPool = item.pool;
  }
  return true;
}
