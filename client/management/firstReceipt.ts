import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { exactRecord, validCount, validTimestamp } from "./groupHealth.ts";

const RECEIPT_FIELDS = ["generation", "sequence", "receivedAt"] as const;
const RECENT_REPORT_LIMIT = 20;

export function validFirstReceipt(device: DeviceRecord, requested?: boolean): boolean {
  if (!Object.hasOwn(device, "firstReceipt")) return true;
  if (requested !== true) return false;

  const receipt: unknown = device.firstReceipt;
  if (receipt === null) return true;
  if (!exactRecord(receipt, RECEIPT_FIELDS)) return false;

  const { generation, sequence, receivedAt } = receipt;
  const { enrollment, lastReportAt, recentReports } = device;
  if (!validCount(generation) || generation === 0 || generation !== enrollment?.generation ||
      !validCount(sequence) || sequence === 0 || !validTimestamp(receivedAt) ||
      !validTimestamp(lastReportAt) || !Array.isArray(recentReports) ||
      recentReports.length === 0 || recentReports.length > RECENT_REPORT_LIMIT) return false;

  let previousSequence = Infinity;
  for (const report of recentReports) {
    if (!validCount(report?.sequence) || report.sequence === 0 ||
        report.sequence >= previousSequence || !validTimestamp(report.receivedAt)) return false;
    previousSequence = report.sequence;
  }

  const oldestReport = recentReports[recentReports.length - 1];
  return sequence === oldestReport.sequence ? receivedAt === oldestReport.receivedAt :
    recentReports.length === RECENT_REPORT_LIMIT && sequence < oldestReport.sequence;
}
