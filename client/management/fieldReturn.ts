import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";
import { validDetailReportControl } from "./reportControl.ts";

const RETURN_FIELDS = ["requestedAt", "confirmedAt", "resumedAt", "firstReport"] as const;
const FIRST_REPORT_FIELDS = ["sequence", "receivedAt"] as const;
const RECENT_REPORT_LIMIT = 20;

function validSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validFieldReturn(device: DeviceRecord, requested?: boolean): boolean {
  if (!Object.hasOwn(device, "fieldReturn")) return true;
  if (requested !== true) return false;

  const evidence: unknown = device.fieldReturn;
  if (evidence === null) return true;
  if (!exactRecord(evidence, RETURN_FIELDS)) return false;
  const { requestedAt, confirmedAt, resumedAt, firstReport } = evidence;
  if (!validTimestamp(requestedAt) || (confirmedAt !== null && !validTimestamp(confirmedAt)) ||
      !validTimestamp(resumedAt)) return false;

  const { reportControl, enrollment, recentReports } = device;
  if (!validDetailReportControl(device) || reportControl?.suspended !== false ||
      reportControl.generation !== enrollment?.generation) return false;
  const latestControl = reportControl.events[0];
  if (latestControl?.action !== "resume" || latestControl.recordedAt !== resumedAt) return false;
  if (firstReport === null) return true;
  if (!exactRecord(firstReport, FIRST_REPORT_FIELDS) || !validSequence(firstReport.sequence) ||
      !validTimestamp(firstReport.receivedAt) || !Array.isArray(recentReports) ||
      recentReports.length > RECENT_REPORT_LIMIT) return false;

  let lowest = Infinity;
  let matches = false;
  for (const report of recentReports) {
    if (!report || !validSequence(report.sequence) || report.sequence >= lowest ||
        !validTimestamp(report.receivedAt)) return false;
    lowest = report.sequence;
    if (report.sequence === firstReport.sequence) {
      if (report.receivedAt !== firstReport.receivedAt) return false;
      matches = true;
    }
  }
  return matches || (recentReports.length === RECENT_REPORT_LIMIT && firstReport.sequence < lowest);
}
