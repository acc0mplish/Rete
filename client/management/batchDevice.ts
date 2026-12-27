import type { BatchDeviceDetail, BatchWatchItem, BatchWatchPage } from "../src/components/management/contracts.ts";
import { exactRecord, positiveInteger, timestamp, validItem } from "./batchWatch.ts";
import { validReportWatchRevision } from "./reportWatch.ts";

const FIELDS = [
  "scopeRevision", "operationId", "startedAt", "snapshotHash", "asOf", "item", "status", "lastReportAt", "lastSequence",
];

function reportStatus(age: number): BatchDeviceDetail["status"] {
  if (age < 0) return "pending";
  if (age <= 180_000) return "normal";
  if (age <= 900_000) return "delayed";
  return "long-unreported";
}

export function validBatchDevice(
  data: unknown, page: BatchWatchPage, original: BatchWatchItem,
): data is BatchDeviceDetail {
  if (!exactRecord(data, FIELDS) || data.scopeRevision !== page.scopeRevision ||
      data.operationId !== page.operationId || data.startedAt !== page.startedAt ||
      data.snapshotHash !== page.snapshotHash || !validReportWatchRevision(data.snapshotHash)) return false;

  const startedAt = timestamp(data.startedAt);
  const asOf = timestamp(data.asOf);
  const { item, status, lastReportAt, lastSequence } = data;
  if (!Number.isFinite(startedAt) || !Number.isFinite(asOf) || !validItem(item, startedAt) ||
      item.id !== original.id || item.generation !== original.generation || item.watchId !== original.watchId ||
      (original.state !== "waiting" && (item.state !== original.state ||
        item.finishedAt !== original.finishedAt || item.sequence !== original.sequence))) return false;

  const reportTime = timestamp(lastReportAt);
  if (lastReportAt === null ? lastSequence !== null :
    !Number.isFinite(reportTime) || !positiveInteger(lastSequence)) return false;
  if (item.state === "received" &&
      (item.sequence === null || !positiveInteger(lastSequence) || lastSequence < item.sequence ||
        (lastSequence === item.sequence && lastReportAt !== item.finishedAt))) return false;

  return status === "suspended" || status === "outage" ||
    status === (lastReportAt === null ? "never-reported" : reportStatus(asOf - reportTime));
}
