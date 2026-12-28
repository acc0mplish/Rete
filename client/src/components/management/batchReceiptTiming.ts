import { validTimestamp } from "../../../management/groupHealth.ts";
import type { BatchWatchItem, BatchWatchPage } from "./contracts.ts";
import { followUpCounts } from "./followUpStatus.ts";

export type ReceiptTiming = "later" | "earlier" | "missing" | "held" | "other";

export function receiptTiming(
  item: BatchWatchItem,
  row: NonNullable<BatchWatchPage["followUp"]>[number],
  asOf: string,
): ReceiptTiming {
  const { state, finishedAt } = item;
  if (state !== "expired" && state !== "interrupted" && state !== "cancelled") return "other";
  if (item.id !== row.id || !validTimestamp(finishedAt) || !validTimestamp(asOf) || finishedAt > asOf) {
    return "held";
  }

  const { status, lastReportAt, lastSequence } = row;
  if (status === "never-reported" && lastReportAt === null && lastSequence === null) return "missing";
  if (status !== "normal" && status !== "delayed" && status !== "long-unreported") return "held";
  if (lastSequence === null || !Number.isSafeInteger(lastSequence) || lastSequence <= 0 ||
      !validTimestamp(lastReportAt) || lastReportAt > asOf) return "held";

  return lastReportAt > finishedAt ? "later" : "earlier";
}

export function receiptTimingCounts(page: BatchWatchPage): ReadonlyMap<ReceiptTiming, number> | null {
  const { asOf, followUp, items } = page;
  if (!asOf || !followUp || !followUpCounts(page)) return null;

  const counts = new Map<ReceiptTiming, number>([
    ["later", 0],
    ["earlier", 0],
    ["missing", 0],
    ["held", 0],
    ["other", 0],
  ]);
  for (const [index, item] of items.entries()) {
    const timing = receiptTiming(item, followUp[index], asOf);
    counts.set(timing, (counts.get(timing) ?? 0) + 1);
  }
  return counts;
}
