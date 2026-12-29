import { validTimestamp } from "../../../management/groupHealth.ts";
import type { DeviceRecord } from "./contracts.ts";

function positiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function registrationEvidence(device: DeviceRecord):
  "waiting" | "missing" | "mismatch" | "aligned" | null {
  const { enrollment, firstReceipt, reportCertificate, lastReportAt, recentReports } = device;
  if (enrollment === undefined || firstReceipt === undefined || reportCertificate === undefined) return null;

  const { generation, events } = enrollment;
  const change = events[0];
  if (!change || change.kind === "retired" || change.kind === "baseline" ||
    !positiveSafeInteger(generation) || change.generation !== generation ||
    change.siteId !== device.site.id || !validTimestamp(change.recordedAt)) return "mismatch";

  const latest = recentReports?.[0];
  if (lastReportAt === null) {
    return firstReceipt === null && reportCertificate === null && !recentReports?.length
      ? "waiting" : "mismatch";
  }
  if (firstReceipt === null || reportCertificate === null) return "missing";

  if (!recentReports || !latest || firstReceipt.generation !== generation ||
    !positiveSafeInteger(firstReceipt.sequence) || !positiveSafeInteger(latest.sequence) ||
    firstReceipt.sequence > latest.sequence ||
    !validTimestamp(firstReceipt.receivedAt) || !validTimestamp(lastReportAt) ||
    !validTimestamp(reportCertificate.asOf) ||
    latest.receivedAt !== lastReportAt || reportCertificate.receivedAt !== lastReportAt ||
    (firstReceipt.sequence === latest.sequence && firstReceipt.receivedAt !== lastReportAt) ||
    change.recordedAt > firstReceipt.receivedAt || firstReceipt.receivedAt > lastReportAt ||
    lastReportAt > reportCertificate.asOf) return "mismatch";

  let previousSequence = Infinity;
  for (const report of recentReports) {
    if (!report || !positiveSafeInteger(report.sequence) ||
      report.sequence >= previousSequence || report.sequence < firstReceipt.sequence ||
      !validTimestamp(report.receivedAt) ||
      report.receivedAt < firstReceipt.receivedAt || report.receivedAt > lastReportAt ||
      (report.sequence === firstReceipt.sequence && report.receivedAt !== firstReceipt.receivedAt)) {
      return "mismatch";
    }
    previousSequence = report.sequence;
  }

  return "aligned";
}
