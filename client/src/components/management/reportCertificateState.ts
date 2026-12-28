import { validTimestamp } from "../../../management/groupHealth.ts";
import type { ReportCertificate } from "./contracts.ts";

const THIRTY_DAYS_MS = 30 * 86400000;

export function reportCertificateState(
  value: ReportCertificate,
): "expired" | "soon" | "later" | "unknown" {
  if (
    !validTimestamp(value.asOf) ||
    !validTimestamp(value.expiresAt) ||
    !validTimestamp(value.receivedAt)
  ) {
    return "unknown";
  }

  const asOf = Date.parse(value.asOf);
  if (asOf < Date.parse(value.receivedAt)) {
    return "unknown";
  }

  const expiresAt = Date.parse(value.expiresAt);
  if (expiresAt <= asOf) {
    return "expired";
  }

  return expiresAt - asOf <= THIRTY_DAYS_MS ? "soon" : "later";
}
