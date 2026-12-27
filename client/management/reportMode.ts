import type { ClientPage, ClientQuery } from "../src/components/management/contracts.ts";

export function validReportModePage(
  { reportModeCounts: counts, total, items }: ClientPage,
  { reportMode, featureStatus, versionState, status }: ClientQuery,
): boolean {
  if (counts === undefined) return reportMode == null;
  if (counts === null || typeof counts !== "object" || Array.isArray(counts) ||
      Object.keys(counts).length !== 2 ||
      !Object.hasOwn(counts, "accepting") || !Object.hasOwn(counts, "suspended")) return false;

  const { accepting, suspended } = counts;
  if (!Number.isSafeInteger(accepting) || accepting < 0 ||
      !Number.isSafeInteger(suspended) || suspended < 0 ||
      !Number.isSafeInteger(total) || total < 0 ||
      !Array.isArray(items) || items.length > total) return false;
  const sum = accepting + suspended;
  if (!Number.isSafeInteger(sum)) return false;

  const expected = reportMode == null ? sum : counts[reportMode];
  const hasLaterFilter = featureStatus != null || versionState != null || status != null;
  if (expected === undefined || (hasLaterFilter ? total > expected : total !== expected)) return false;

  let suspendedRows = 0;
  for (const row of items) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return false;
    const marker = row.reportSuspended;
    if (Object.hasOwn(row, "reportSuspended") && marker !== true) return false;
    const mode = marker === true ? "suspended" : "accepting";
    if (reportMode != null && mode !== reportMode) return false;
    if (mode === "suspended") suspendedRows++;
  }
  return suspendedRows <= suspended && items.length - suspendedRows <= accepting;
}
