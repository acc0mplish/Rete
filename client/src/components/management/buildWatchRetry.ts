import { canRecheck, compareRecheck } from "./batchRecheck.ts";
import type { BatchRetryRequest, BatchWatchPage, DeviceId } from "./contracts.ts";

export function buildWatchRetry(
  before: BatchWatchPage, page: BatchWatchPage, ids: readonly DeviceId[], operationId: string,
): BatchRetryRequest | null {
  const comparison = compareRecheck(before, page, ids);
  const { asOf, followUp } = page;
  if (!comparison || comparison.some((row) => row.changed) || !asOf || !followUp) return null;

  const selected = new Set(ids);
  const targets: BatchRetryRequest["targets"][number][] = [];
  for (const [index, item] of page.items.entries()) {
    if (!selected.has(item.id)) continue;

    const row = followUp[index];
    const { id, generation, watchId, state } = item;
    if (!row || !canRecheck(item, row) || watchId === null ||
        (state !== "expired" && state !== "interrupted" && state !== "cancelled")) return null;

    const { status, lastSequence } = row;
    if (status !== "delayed" && status !== "long-unreported" && status !== "never-reported") return null;

    targets.push({ id, generation, watchId, state, status, lastSequence });
  }

  if (targets.length !== selected.size) return null;
  return { operationId, snapshotHash: before.snapshotHash, asOf, targets };
}
