import type { BatchWatchItem, BatchWatchPage, DeviceId } from "./contracts.ts";
import { followUpCounts } from "./followUpStatus.ts";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

export type RecheckField = "state" | "finishedAt" | "sequence" | "status" | "lastReportAt" | "lastSequence";

export type RecheckRow = {
  readonly id: DeviceId;
  readonly changed: boolean;
  readonly beforeStatus: FollowUpRow["status"];
  readonly afterStatus: FollowUpRow["status"];
  readonly fields: readonly RecheckField[];
};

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

  if (!followUpCounts(before) || !followUpCounts(after)) return null;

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
    const fields: RecheckField[] = [];
    if (item.state !== latest.state) fields.push("state");
    if (item.finishedAt !== latest.finishedAt) fields.push("finishedAt");
    if (item.sequence !== latest.sequence) fields.push("sequence");
    if (row.status !== latestRow.status) fields.push("status");
    if (row.lastReportAt !== latestRow.lastReportAt) fields.push("lastReportAt");
    if (row.lastSequence !== latestRow.lastSequence) fields.push("lastSequence");
    results.push({
      id,
      changed: fields.length > 0,
      beforeStatus: row.status,
      afterStatus: latestRow.status,
      fields,
    });
  }
  return results;
}
