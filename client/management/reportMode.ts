import { matchesVersionSourcePage, type ClientPage, type ClientQuery } from "../src/components/management/contracts.ts";

const receiptKeys = ["waiting", "suspendedEmpty", "received", "suspendedReceived"] as const;

function validReceiptCounts(
  page: ClientPage,
  query: ClientQuery,
  counts: NonNullable<ClientPage["receiptCounts"]>,
  modes: NonNullable<ClientPage["reportModeCounts"]>,
): boolean {
  if (counts === null || typeof counts !== "object" || Array.isArray(counts) ||
      Object.keys(counts).length !== receiptKeys.length ||
      !receiptKeys.every(key => Object.hasOwn(counts, key) && Number.isSafeInteger(counts[key]) && counts[key] >= 0)) {
    return false;
  }

  const { versionSourceCounts: sources, total, items } = page;
  if (sources == null || Array.isArray(sources) || !matchesVersionSourcePage(query, page)) return false;

  const { waiting, suspendedEmpty, received, suspendedReceived } = counts;
  const withoutReceipt = waiting + suspendedEmpty;
  const withReceipt = received + suspendedReceived;
  const accepting = waiting + received;
  const suspended = suspendedEmpty + suspendedReceived;
  if (withoutReceipt + withReceipt !== total || accepting > modes.accepting || suspended > modes.suspended ||
      withoutReceipt > sources.unreported || withReceipt > sources.desktop + sources.other) return false;

  const { reportMode, versionSource, status } = query;
  if ((reportMode === "accepting" && suspended !== 0) || (reportMode === "suspended" && accepting !== 0) ||
      ((versionSource === "unreported" || status === "never-reported") && withReceipt !== 0) ||
      ((versionSource === "desktop" || versionSource === "other" ||
        status === "normal" || status === "delayed" || status === "long-unreported") && withoutReceipt !== 0)) {
    return false;
  }

  const seen = { waiting: 0, suspendedEmpty: 0, received: 0, suspendedReceived: 0 };
  return items.every(row => {
    if (row.lastReportAt === null) {
      const key = row.reportSuspended === true ? "suspendedEmpty" : "waiting";
      return ++seen[key] <= counts[key];
    }
    const key = row.reportSuspended === true ? "suspendedReceived" : "received";
    return ++seen[key] <= counts[key];
  });
}

export function validReportModePage(
  page: ClientPage,
  query: ClientQuery,
): boolean {
  if (page == null) return false;
  const { reportModeCounts: counts, receiptCounts, total, items } = page;
  const { reportMode, featureStatus, versionState, status, attention } = query;
  if (counts === undefined) return receiptCounts === undefined && reportMode == null;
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
  const hasLaterFilter = featureStatus != null || versionState != null || status != null || attention === "only";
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
  return suspendedRows <= suspended && items.length - suspendedRows <= accepting &&
    (receiptCounts === undefined || validReceiptCounts(page, query, receiptCounts, counts));
}
