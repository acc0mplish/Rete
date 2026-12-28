import type { BatchWatchItem, RecentReport } from "../src/components/management/contracts.ts";
import { exactRecord, positiveInteger, timestamp } from "./batchValidation.ts";
import { validVersion } from "./desktopBuild.ts";

const ENTRY_FIELDS = ["id", "baselineSequence", "baseline", "latest"];
const REPORT_FIELDS = ["sequence", "receivedAt", "os", "version"];

function validReport(report: unknown): report is RecentReport {
  if (!exactRecord(report, REPORT_FIELDS)) return false;
  const { sequence, receivedAt, os, version } = report;
  return positiveInteger(sequence) && Number.isFinite(timestamp(receivedAt)) && validVersion(version) &&
    (os === "macos" || os === "windows" || os === "linux");
}

export function validBatchVersionEntry(
  entry: unknown, item: BatchWatchItem, followUp: Record<string, unknown>,
): boolean {
  if (!exactRecord(entry, ENTRY_FIELDS) || entry.id !== item.id) return false;
  const { baselineSequence, baseline, latest } = entry;
  if (latest === null) {
    if (followUp.lastSequence !== null || followUp.lastReportAt !== null) return false;
  } else if (!validReport(latest) ||
      latest.sequence !== followUp.lastSequence || latest.receivedAt !== followUp.lastReportAt) return false;

  if (item.watchId === null) return baselineSequence === null && baseline === null;
  if (baselineSequence !== 0 && !positiveInteger(baselineSequence)) return false;
  if (baseline !== null && (!validReport(baseline) || baseline.sequence !== baselineSequence)) return false;
  if (item.state === "received" && (item.sequence === null || item.sequence <= baselineSequence)) return false;
  if (latest === null) return baseline === null;
  if (latest.sequence < baselineSequence) return false;
  if (latest.sequence !== baselineSequence) return item.state !== "waiting";
  return baseline !== null && baseline.receivedAt === latest.receivedAt &&
    baseline.os === latest.os && baseline.version === latest.version;
}
