import type { BatchHistoryItem } from "../src/components/management/contracts.ts";
import { exactRecord, positiveInteger, timestamp } from "./batchValidation.ts";
import { validReportWatchOperationId, validReportWatchRevision } from "./reportWatch.ts";

const LINK_FIELDS = ["parent", "children"];
const ITEM_FIELDS = ["operationId", "startedAt", "snapshotHash", "targetCount"];

function validSummary(item: unknown): item is BatchHistoryItem {
  return exactRecord(item, ITEM_FIELDS) && validReportWatchOperationId(item.operationId) &&
    Number.isFinite(timestamp(item.startedAt)) && validReportWatchRevision(item.snapshotHash) &&
    positiveInteger(item.targetCount) && item.targetCount <= 100;
}

export function validBatchLinks(links: unknown, current: BatchHistoryItem): boolean {
  if (!exactRecord(links, LINK_FIELDS) || !Array.isArray(links.children) ||
      links.children.length > current.targetCount) return false;

  const seen = new Set([current.operationId]);
  const { parent, children } = links;
  if (parent !== null) {
    if (!validSummary(parent) || seen.has(parent.operationId) || parent.startedAt > current.startedAt ||
        parent.targetCount < current.targetCount ||
        (parent.targetCount === current.targetCount && parent.snapshotHash !== current.snapshotHash)) return false;
    seen.add(parent.operationId);
  }

  let previous: BatchHistoryItem | undefined;
  let targetTotal = 0;
  for (const child of children) {
    if (!validSummary(child) || seen.has(child.operationId) || child.startedAt < current.startedAt ||
        (child.targetCount === current.targetCount && child.snapshotHash !== current.snapshotHash) ||
        (previous && (previous.startedAt < child.startedAt ||
          (previous.startedAt === child.startedAt && previous.operationId > child.operationId)))) return false;
    targetTotal += child.targetCount;
    if (targetTotal > current.targetCount) return false;
    seen.add(child.operationId);
    previous = child;
  }
  return true;
}
