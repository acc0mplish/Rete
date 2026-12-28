import type { BatchWatchItem, BatchWatchPage, DeviceId } from "./contracts.ts";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

export type RecheckRow = { readonly id: DeviceId; readonly changed: boolean };

export function canRecheck(item: BatchWatchItem, row: FollowUpRow | undefined): boolean {
  return row !== undefined && item.id === row.id &&
    (item.state === "expired" || item.state === "interrupted" || item.state === "cancelled") &&
    (row.status === "delayed" || row.status === "long-unreported" || row.status === "never-reported") &&
    (row.lastReportAt === null ||
      (item.finishedAt !== null && Date.parse(row.lastReportAt) <= Date.parse(item.finishedAt)));
}

export function compareRecheck(
  before: BatchWatchPage, after: BatchWatchPage, ids: readonly DeviceId[],
): RecheckRow[] | null {
  if (!before.followUp || !after.followUp || !before.asOf || !after.asOf ||
      before.builds !== undefined || after.builds !== undefined ||
      before.versions !== undefined || after.versions !== undefined ||
      before.attempts !== undefined || after.attempts !== undefined ||
      !(Date.parse(after.asOf) >= Date.parse(before.asOf)) ||
      before.operationId !== after.operationId || before.startedAt !== after.startedAt ||
      before.snapshotHash !== after.snapshotHash || before.scopeRevision !== after.scopeRevision ||
      before.items.length !== after.items.length || ids.length === 0 ||
      new Set(ids).size !== ids.length) return null;

  // The adapter validates that follow-up rows align with the full item list.
  const indices = new Map<DeviceId, number>();
  for (const [index, item] of before.items.entries()) {
    const latest = after.items[index];
    if (!latest || item.id !== latest.id || item.generation !== latest.generation ||
        item.watchId !== latest.watchId) return null;
    indices.set(item.id, index);
  }

  const results: RecheckRow[] = [];
  for (const id of ids) {
    const index = indices.get(id);
    if (index === undefined) return null;
    const item = before.items[index];
    const latest = after.items[index];
    const row = before.followUp[index];
    const latestRow = after.followUp[index];
    if (!row || !latestRow || !canRecheck(item, row)) return null;
    results.push({
      id,
      changed: item.state !== latest.state || item.finishedAt !== latest.finishedAt ||
        item.sequence !== latest.sequence || row.status !== latestRow.status ||
        row.lastReportAt !== latestRow.lastReportAt || row.lastSequence !== latestRow.lastSequence,
    });
  }
  return results;
}
