import { validTimestamp } from "../../../management/groupHealth.ts";
import type { AssetReadRow } from "./assetBatchRead.ts";

const WINDOW_MS = 1_800_000;
const MIN_TIMESTAMP = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_TIMESTAMP = Date.parse("9999-12-31T23:59:59.999Z");

export function parseRolloutStart(value: string): number | null {
  const timestamp = value.trim();
  return validTimestamp(timestamp) ? Date.parse(timestamp) : null;
}

export type RolloutResult = "within" | "late" | "before" | "unknown";

export function rolloutResult({ record, expected, asOf }: AssetReadRow, start: number): RolloutResult {
  const end = start + WINDOW_MS;
  if (!Number.isSafeInteger(start) || start < MIN_TIMESTAMP || end > MAX_TIMESTAMP) return "unknown";
  if (record?.kind !== "active" || record.event !== "registered") return "unknown";

  const { generation, firstReceipt, recordedAt, lastReportAt } = record;
  if (!firstReceipt ||
    !Number.isSafeInteger(generation) || generation <= 0 ||
    expected !== generation || firstReceipt.generation !== generation ||
    !Number.isSafeInteger(firstReceipt.sequence) || firstReceipt.sequence <= 0) {
    return "unknown";
  }

  const { receivedAt } = firstReceipt;
  if (!validTimestamp(recordedAt) || !validTimestamp(receivedAt) ||
    !validTimestamp(lastReportAt) || !validTimestamp(asOf)) return "unknown";

  const registered = Date.parse(recordedAt);
  const received = Date.parse(receivedAt);
  const reported = Date.parse(lastReportAt);
  if (registered > received || received > reported || reported > Date.parse(asOf)) return "unknown";
  if (registered < start) return "before";
  return received <= end ? "within" : "late";
}
