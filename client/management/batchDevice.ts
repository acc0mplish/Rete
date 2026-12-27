import type { BatchDeviceDetail, BatchWatchItem, BatchWatchPage } from "../src/components/management/contracts.ts";
import { exactRecord, timestamp, validBatchReport, validItem } from "./batchValidation.ts";
import { validReportWatchRevision } from "./reportWatch.ts";

const FIELDS = [
  "scopeRevision", "operationId", "startedAt", "snapshotHash", "asOf", "item", "status", "lastReportAt", "lastSequence",
];

export function validBatchDevice(
  data: unknown, page: BatchWatchPage, original: BatchWatchItem,
): data is BatchDeviceDetail {
  if (!exactRecord(data, FIELDS) || data.scopeRevision !== page.scopeRevision ||
      data.operationId !== page.operationId || data.startedAt !== page.startedAt ||
      data.snapshotHash !== page.snapshotHash || !validReportWatchRevision(data.snapshotHash)) return false;

  const startedAt = timestamp(data.startedAt);
  const asOf = timestamp(data.asOf);
  const { item } = data;
  if (!Number.isFinite(startedAt) || !Number.isFinite(asOf) || !validItem(item, startedAt) ||
      item.id !== original.id || item.generation !== original.generation || item.watchId !== original.watchId ||
      (original.state !== "waiting" && (item.state !== original.state ||
        item.finishedAt !== original.finishedAt || item.sequence !== original.sequence))) return false;

  return validBatchReport(item, asOf, data);
}
