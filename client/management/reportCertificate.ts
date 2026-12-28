import type { DeviceRecord } from "../src/components/management/contracts.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";

const CERTIFICATE_FIELDS = ["receivedAt", "expiresAt", "asOf"] as const;

export function validReportCertificate(device: DeviceRecord, requested?: boolean): boolean {
  if (!Object.hasOwn(device, "reportCertificate")) return true;
  if (requested !== true) return false;

  const certificate: unknown = device.reportCertificate;
  return certificate === null || (exactRecord(certificate, CERTIFICATE_FIELDS) &&
    validTimestamp(certificate.receivedAt) && certificate.receivedAt === device.lastReportAt &&
    validTimestamp(certificate.expiresAt) && validTimestamp(certificate.asOf));
}
